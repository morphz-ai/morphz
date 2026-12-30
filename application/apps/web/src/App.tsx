import {
  useCommentDiscussions,
  CommentDiscussionPanel,
  CommentDiscussionMarks,
} from "./CommentDiscussions.js";
import { SafeMarkdown } from "./SafeMarkdown.js";
import { isSoftwareWebGLRenderer } from "./software-webgl.js";
import {
  Suspense,
  createElement,
  lazy,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useCallback,
  useMemo,
  type CSSProperties,
} from "react";
import { z } from "zod";
import { flushSync } from "react-dom";
import {
  Home,
  MessageSquareText,
  X,
  Link2,
  RefreshCw,
  Search,
  Mic,
  Square,
  SlidersHorizontal,
  ListChecks,
  Loader2,
  LoaderCircle,
  PanelLeft,
  PanelLeftClose,
  PanelLeftDashed,
  BookMarked,
  Download,
  SquarePen,
} from "lucide-react";
import {
  spaceKind,
  inConversation,
  applicationFor,
} from "../../../packages/core/src/model.js";
import { actorName, useWorkspace, storageScope } from "./client.js";
import { t, useLocale } from "./i18n/index.js";
import { compareLocaleStrings } from "./i18n/format.js";
import { hasPrimaryShortcutModifier } from "./keyboard-shortcuts.js";
const CreateDialog = lazy(() =>
  import("./features/creation/CreateDialog.js").then((m) => ({
    default: m.CreateDialog,
  })),
);
import { CreateProjectDialog } from "./CreateProjectDialog.js";
const ProjectHub = lazy(() =>
  import("./ProjectHub.js").then((m) => ({ default: m.ProjectHub })),
);
import {
  ProjectAssociationDialog,
  type ProjectAssociationOutcome,
  type ProjectAssociationRequest,
} from "./ProjectAssociationDialog.js";
import {
  useObjectAnnotations,
  objectAnnotationItems,
} from "./features/content/ObjectAnnotations.js";
import { createAnnotationsInspectorContribution, retainedAnnotationsContribution } from "./features/content/annotations-inspector-contribution.js";
import {
  resolveGenericInspectorOwner,
  useInspectorOwner,
} from "./host/use-inspector-owner.js";
import { createCognitiveInspectorContribution } from "./features/applications/cognitive-inspector-contribution.js";
import {
  discussionAnchorShape,
  parseBoundedOpaqueLocator,
  type BrowserDiscussionSummary,
  type DeclarativeInspectorPanel,
} from "../../../packages/cognitive-app-sdk/src/browser-wire.js";
import {
  commentDiscussionSourceKey,
  nativeDiscussionDescriptorSchema,
} from "../../../packages/core/src/comment-discussions.js";
import type {
  TextQuote,
  TextQuoteSource,
} from "../../../packages/core/src/text-quotes.js";
import type { QuotePoint } from "./text-quote-dom.js";
import type { CognitiveSurfaceContext } from "../../../packages/core/src/cognitive-app-surface-context.js";
const ArtifactEditor = lazy(() =>
  import("./ArtifactEditor.js").then((m) => ({ default: m.ArtifactEditor })),
);
import { ComposerActionBar } from "./ComposerActionBar.js";
import { ComposerStatus } from "./ComposerStatus.js";
import { ComposerScope } from "./ComposerScope.js";
import { inputApplicationReference } from "./host/input-application-reference.js";
import { resendRecordedInput } from "./host/resend-recorded-input.js";
import { mergeFailedInputIntoDraft } from "./data/local-saved-input-recovery.js";
import {
  detachComposerAssociation,
  inputSurfaceDetached,
} from "./host/input-surface-association.js";
import {
  composerTerminalContext,
  type TerminalContext,
} from "./features/terminal/terminal-context.js";
import { ComposerExecutionSettings } from "./ComposerExecutionSettings.js";
import { invalidateExecutionTargetsCache } from "./ComposerSessionPermissions.js";
const AddExecutionNodeDialog = lazy(() =>
  import("./AddExecutionNodeDialog.js").then((m) => ({
    default: m.AddExecutionNodeDialog,
  })),
);
import { ComposerContextCapacity } from "./ComposerContextCapacity.js";
const ConnectionDetails = lazy(() =>
  import("./ConnectionDetails.js").then((m) => ({
    default: m.ConnectionDetails,
  })),
);
import type { SettingsSection } from "./SettingsDialog.js";
import { visibleProfileMenuTrigger } from "./profile-menu-focus.js";
const SettingsDialog = lazy(() =>
  import("./SettingsDialog.js").then((m) => ({ default: m.SettingsDialog })),
);
const ChannelOnboardingDialog = lazy(() =>
  import("./channels/ChannelOnboardingDialog.js").then((m) => ({
    default: m.ChannelOnboardingDialog,
  })),
);
import { DialogueChannelList } from "./channels/DialogueChannelList.js";
import { DialogueChannelSwitcher } from "./channels/DialogueChannelSwitcher.js";
import {
  ChannelComposerHint,
  channelComposerHintText,
  ChannelThreadBanner,
} from "./channels/ChannelThreadBanner.js";
import { retryChannelDelivery } from "./channels/channel-client.js";
import {
  useActiveChannelAccount,
  useChannelDeliveries,
} from "./channels/useChannels.js";
import type { CollaboratorView } from "../../../packages/core/src/collaborators.js";
import { CollaboratorsSidebarList } from "./collaborators/CollaboratorsSidebarList.js";
const CodeAddProjectDialog = lazy(() =>
  import("./features/code/CodeAddProjectDialog.js").then((m) => ({
    default: m.CodeAddProjectDialog,
  })),
);
import { CodeSidebarList } from "./features/code/CodeSidebarList.js";
import { useCodeWorkspaceController } from "./features/code/useCodeWorkspaceController.js";
import { createCodeAppPrivateStore } from "./host/code-sdk-host.js";
import {
  CODE_INSPECTOR_PANEL_ID,
  createCodeInspectorContribution,
} from "./features/code/code-inspector-contribution.js";
import {
  codeApplication as codeAppManifest,
  terminalApplication as terminalAppManifest,
} from "../../../packages/core/src/applications.js";
import {
  isCollaboratorConversationId,
  resolveNextCollaboratorTab,
} from "./collaborators/collaborator-helpers.js";
import type {
  ChannelAccountView,
  ChannelKind,
} from "../../../packages/core/src/channels.js";
import { ProfileMenu } from "./ProfileMenu.js";
import {
  hostedWebsiteHomeHref,
  hostedWebsiteLogoutTarget,
  logoutHostedWebWorkspace,
} from "./hosted-website-navigation.js";
import type { DesktopCloudState, DesktopUpdateState } from "./desktop.js";
import { DesktopCloudMenu } from "./DesktopCloudMenu.js";
const CloudLoginDialog = lazy(() =>
  import("./CloudLoginDialog.js").then((m) => ({
    default: m.CloudLoginDialog,
  })),
);
import { WebCloudAgentMenu } from "./WebCloudAgentMenu.js";
const LocalAgentUploadDialog = lazy(() =>
  import("./LocalAgentUploadDialog.js").then((m) => ({
    default: m.LocalAgentUploadDialog,
  })),
);
import { useShowDesktopCloudEntry } from "./desktop-cloud-entry.js";
import { useProfile } from "./useProfile.js";
import { useComposerPreferences } from "./useComposerPreferences.js";
import { useSessionEvaluation } from "./useSessionEvaluation.js";
import type { SessionPermissionsSnapshot } from "../../../packages/core/src/session-permissions.js";
import { AppearanceMenu } from "./AppearanceControls.js";
import { CosmicButterflyBackdrop } from "./CosmicButterflyBackdrop.js";
const ButterflyGuidedTour = lazy(() =>
  import("./OnboardingExperience.js").then((m) => ({
    default: m.ButterflyGuidedTour,
  })),
);
const FirstLaunchWelcomeOverlay = lazy(() =>
  import("./OnboardingExperience.js").then((m) => ({
    default: m.FirstLaunchWelcomeOverlay,
  })),
);
import { inputDispatchMode } from "./interface-preferences.js";
import {
  draftOwner,
  requirePersistentDraftOwner,
} from "./local-preferences.js";
import { composerFileLimit } from "../../../packages/core/src/execution-files.js";
import {
  emitStagedDraftChanged,
  emitStagedDraftExternalUpdate,
  mergeStagedDraftIntoComposerDraft,
  parseStagedDraftMarkdown,
  readStagedDocumentDraft,
  serializeStagedDraftMarkdown,
  STAGED_DRAFT_CHANGED_EVENT,
  stagedDraftFilename,
  stagedDraftStorageId,
  type StagedDraftAttachment,
} from "./features/content/staged-drafts.js";
import {
  useStagedDraftFiles,
  useStagedDraftStorage,
} from "./features/content/use-staged-draft-files.js";
import {
  inputIntents,
  type InputIntent,
} from "../../../packages/core/src/input-intent.js";
import { Conversation, type ExchangePosition } from "./Conversation.js";
import { exchangeDraftLengthError } from "./host/exchange-draft-validation.js";
import {
  ConversationHistoryNotice,
  WorkspaceNotice,
  WorkspaceToast,
  isTransientConfirmationNotice,
} from "./WorkspaceNotice.js";
import { ComposerSendButton } from "./ComposerSendButton.js";
import { CollapsedComposerEntry } from "./features/exchange/CollapsedComposerEntry.js";
import { collapsedComposerState } from "./features/exchange/collapsed-composer-state.js";
import { TextQuoteDrafts, TextQuoteProvider } from "./TextQuotes.js";
import {
  replaceComposerSurface,
  updateComposerDraft,
} from "./composer-drafts.js";
import { quoteSource, revealTextQuote } from "./text-quote-dom.js";
import { ExecutionSidebar } from "./ExecutionSidebar.js";
import { SubjectSidebar } from "./SubjectSidebar.js";
import { createMonitorInspectorContribution } from "./features/monitor/MonitorInspector.js";
import { MonitorSource } from "./features/monitor/MonitorSource.js";
import {readReferenceSource} from "./ObjectResults.js";
import type {SourceRequest} from "../../../packages/core/src/object-reference.js";
import { RoutineProvider } from "./features/routines/routine-context.js";
import {
  ResourceActionsProvider,
  type LocalDocumentOpenRequest,
} from "./resource-actions.js";
import {
  createLocalDocumentsClient,
  isLocalDocumentsAvailable,
} from "./features/local-documents/local-documents-client.js";
import type { LocalDocumentOpenResult } from "../../../packages/core/src/local-documents.js";
const LocalDocumentCanvas = lazy(() =>
  import("./features/local-documents/LocalDocumentCanvas.js").then((m) => ({
    default: m.LocalDocumentCanvas,
  })),
);
const LocalDirectoryView = lazy(() =>
  import("./features/local-documents/LocalDirectoryView.js").then((m) => ({
    default: m.LocalDirectoryView,
  })),
);
import type { ResourceAddress } from "../../../packages/core/src/resource-address.js";
import { ComputerStage } from "./ComputerView.js";
import {
  UserInputDialogHost,
  type UserInputDialogHandle,
} from "./UserInputDialogHost.js";
import { SubjectObjectives } from "./SubjectObjectives.js";
import { subjectLogoState } from "./subject-sidebar-model.js";
import { SubjectLogo } from "./SubjectLogo.js";
import { ApplicationDock } from "./ApplicationDock.js";
import { WorkspaceTopbar } from "./shell/WorkspaceTopbar.js";
import { PinnedSidebarNav } from "./PinnedSidebarNav.js";
import {
  AppShortcutMenu,
  type AppShortcutMenuAnchor,
} from "./AppShortcutMenu.js";
import { Button, Input, Textarea } from "./components/ui/index.js";
import {
  composeBodyWithLibraryRefs,
  detectAtLibraryTrigger,
  stripAtLibraryTrigger,
  type LibraryRefItem,
} from "./features/content/library-reference-format.js";
import {
  LibraryReferencePicker,
  type LibraryReferencePickerHandle,
} from "./features/content/LibraryReferencePicker.js";
import {
  cognitiveAvailabilityReason,
  cognitiveApplicationTargets,
  presentationKey,
  presentationTitle,
  projectApplicationPresentation,
  type ApplicationPresentationEntry,
  type CognitiveApplicationEntry,
} from "./application-presentation.js";
import {
  addUninstalledApplication,
  filterInstalledApplications,
  isUninstallableApplication,
  removeUninstalledApplication,
  uninstalledBuiltinApplications,
} from "./application-management-model.js";
import {
  pinnedPresentationApplications,
} from "./application-dock-model.js";
import {
  placeDockApplication,
  removeDockApplication,
} from "./application-dock-interaction.js";
import {
  coreKeyForView,
  coreSurfaceForKey,
  type CoreSurfaceView,
} from "./core-surface-applications.js";
import { filterExperimentalPresentationEntries } from "./experimental-applications.js";
import {
  CODE_SIDEBAR_KEY,
  COLLABORATORS_SIDEBAR_KEY,
  DIALOGUE_SIDEBAR_KEY,
  PROJECTS_SIDEBAR_KEY,
  catalogWithCoreSurfaceEntries,
  effectiveSidebarKeys,
  filterSidebarCatalog,
  isCognitivePinOpenable,
  isSidebarAppExpanded,
  moveSidebarApplication,
  placeSidebarApplication,
  removeSidebarApplication,
  runningApplicationEntries,
  sidebarPresentationApplications,
  toggleSidebarAppExpanded,
  toggleSidebarApplication,
  unpinnedRunningApplicationEntries,
} from "./sidebar-navigation-model.js";
import type { SidebarDropIndicator } from "./use-application-dock.js";
import { CognitiveApplicationPicker } from "./features/applications/CognitiveApplicationChoices.js";
import { chooseCognitiveApplication } from "./host/cognitive-application-choice.js";
import {
  creationIntentLabel,
  cognitiveCreationChoices,
  cognitiveCreationConflicts,
  prepareCognitiveCreation,
  prepareBuiltinCreation,
  type CognitiveCreationChoice,
} from "./composer-creation-model.js";
import {
  guardCognitiveAppApplicationCommand,
  parseCognitiveAppApplicationTarget,
  sameCognitiveAppApplicationTarget,
  type CognitiveAppApplicationTarget,
} from "../../../packages/core/src/cognitive-app-application-target.js";
import { ProjectConversations } from "./ProjectConversations.js";
import {
  ProjectMenu,
  ProjectActionDialog,
  type ProjectAction,
} from "./ProjectManagement.js";
import {
  projectDirectoryMetrics,
  projectStatus,
  type Project,
} from "../../../packages/core/src/projects.js";
import { type ComposerOption } from "./ComposerOptions.js";
import { ExchangePanel, ExchangeControls } from "./ExchangePanel.js";
import { BrandMark } from "./BrandMark.js";
import {
  resolveBrowserChromeColor,
  resolveBrowserChromeScheme,
  syncBrowserChromeTheme,
} from "./browser-chrome-theme.js";
import {
  APPEARANCE_HINT_KEY,
  readAppearanceHint,
  resolveSplashTheme,
  shouldShowImmediateSplash,
  StartupSplashOverlay,
  StartupSplashPresence,
  useStartupSplashActive,
  useStartupSplashDeferWorkspace,
  writeAppearanceHint,
  writeDesktopCloudModeHint,
} from "./StartupButterflyStage.js";
import { isColdStartErrorCode } from "./startup-preload.js";
const ObjectCollection = lazy(() =>
  import("./ObjectCollection.js").then((m) => ({
    default: m.ObjectCollection,
  })),
);
import { ProjectDirectory } from "./WorkspaceViews.js";
const TaskList = lazy(() =>
  import("./TaskList.js").then((m) => ({ default: m.TaskList })),
);
import { taskListOptions } from "./task-list.js";
import { ApplicationHost } from "./ApplicationHost.js";
import { CognitiveOriginalView } from "./CognitiveOriginalView.js";
import {
  useCognitiveOriginal,
  type CognitiveOriginal,
} from "./host/use-cognitive-original.js";
import type { CognitiveNavigationLocation } from "./host/cognitive-navigation-location.js";
import { useCognitiveView } from "./host/use-cognitive-view.js";
const CognitiveDocumentView = lazy(() =>
  import("./features/applications/CognitiveDocumentView.js").then((m) => ({
    default: m.CognitiveDocumentView,
  })),
);
import { createCognitiveComposePreparation } from "./host/cognitive-compose-preparation.js";
import { createCognitiveObjectOwner } from "./host/cognitive-object-owner.js";
import { createCognitiveViewOpening } from "./host/cognitive-view-opening.js";
import {
  applicationCall,
  applicationIdentity,
} from "./application-transport.js";
import { modelCatalogCache } from "./cache/workspace-caches.js";
import {
  reasoningLevels,
  resolveReasoningEffort,
  type ModelCatalog,
  type ReasoningEffort,
} from "../../../packages/core/src/inference.js";
import { ApplicationRequestError } from "../../../packages/core/src/application-api.js";
import {
  parseCognitiveAppViewRequest,
  parseCognitiveAppViewResponse,
  type CognitiveAppViewUi,
} from "../../../packages/core/src/cognitive-app-view-api.js";
import {
  cognitiveEntryKeyForSlot,
  readLocalRunningCognitiveViews,
  recordLocalRunningCognitiveView,
  removeLocalRunningCognitiveView,
  sameCognitiveViewSlot,
  type LocalRunningCognitiveView,
  type LocalRunningCognitiveViewSlot,
} from "./data/local-cognitive-app-views.js";
import type { CognitiveBrowserRouterPorts } from "./host/cognitive-browser-router.js";
import { createCognitiveDraftWriter } from "./host/cognitive-draft-writer.js";
import {
  parseCognitiveAppObjectLocator,
  type CognitiveAppObjectLocator,
} from "../../../packages/core/src/cognitive-app-object-locator.js";
import { createApplicationComposePreparation } from "./host/application-compose-preparation.js";
import { createBuiltinApplicationAdapters } from "./host/builtin-application-adapters.js";
import { AgentDirectories, type DirectoryState } from "./AgentDirectories.js";
import {
  browserApplication,
  routineApplication,
  collaboratorsApplication,
  readerApplication,
  writingApplication,
} from "../../../packages/core/src/applications.js";
const Reader = lazy(() =>
  import("./Reader.js").then((m) => ({ default: m.Reader })),
);
import {
  ReadingContext,
  type ReadingSurface,
  type ReadingContextChange,
} from "./ReadingContext.js";
const SearchDocuments = lazy(() =>
  import("./LibraryDialogs.js").then((m) => ({ default: m.SearchDocuments })),
);
import { LibraryUndoToast } from "./LibraryUndoToast.js";
const UnderstandingPanel = lazy(() =>
  import("./UnderstandingPanel.js").then((m) => ({
    default: m.UnderstandingPanel,
  })),
);
const ReadAloudDialog = lazy(() =>
  import("./SpeechDialog.js").then((m) => ({ default: m.ReadAloudDialog })),
);
const SpeechDialog = lazy(() =>
  import("./SpeechDialog.js").then((m) => ({ default: m.SpeechDialog })),
);
const CaptureDialog = lazy(() =>
  import("./CaptureDialog.js").then((m) => ({ default: m.CaptureDialog })),
);
import { MessageAttachments } from "./MessageAttachments.js";
import { useComposerExecutionFiles } from "./composer-execution-files.js";
import type { BrowserView } from "./desktop.js";
import { Notifications } from "./Notifications.js";
import { useDesktopAppearance } from "./useDesktopAppearance.js";
import { useInspectorLayout } from "./InspectorPanel.js";
import { SidebarToggle } from "./SidebarToggle.js";
import {
  SidebarResizeHandle,
  useSidebarLayout,
} from "./SidebarResizeHandle.js";
import { sidebarPreference } from "./sidebar-layout.js";
import { useConversationStream } from "./useConversationStream.js";
import {
  deriveWorkSurface,
  readWorkSurfaceDraft,
  workSurfaceConversationId,
  type WorkSurfaceView,
} from "./host/work-surface.js";
import {
  exchangeVisibility,
  useExchangeController,
  useExchangeControllerFocus,
} from "./host/use-exchange-controller.js";
import {
  createExchangeDraftCommands,
  useExchangeInputDraftState,
  useExchangeConversationDraftState,
  useExchangeDiscardedDraftState,
  type InputDraft,
} from "./host/exchange-drafts.js";
import { createExchangeSubmissionCommands } from "./host/exchange-submission-commands.js";
import { shouldFollowOnSend } from "./interaction.js";
import {
  createWorkspaceNavigationCommands,
  isNavigationPreferenceChange,
  mergeNavigationPreferences,
  useWorkspaceNavigationCommit,
  type NavigationPlace,
  type PreferenceWriter,
  type NavigationIntent,
} from "./host/use-workspace-navigation.js";
import {
  useWorkspaceNavigationHost,
  useWorkspaceNavigationOrigin,
  NavigationHostLifetime,
  NavigationOriginLifetime,
  type CurrentDestination,
  type NavigationIdentity,
  type Preferences,
  type WorkspaceNavigationHost as NavigationHost,
  type WorkspaceNavigationOrigin as NavigationOrigin,
} from "./host/use-workspace-navigation-host.js";
import {
  createSubjectInspectorCloseCommand,
  createSubjectInspectorCommands,
  subjectCollaborationVisible,
  subjectInspectorOpen,
  subjectInspectorPresentation,
  subjectInspectorView,
  useSubjectCollaborationState,
  useSubjectInspectionState,
  useSubjectInspectorCommit,
  useSubjectInspectorMemory,
} from "./host/use-subject-inspector.js";
import {
  conversationMessages,
  hasUnreadReplies,
  projectConversationReadScope,
  replyReceipts,
} from "./conversation-read.js";
import {
  useExchangeReadAcknowledgement,
  useExchangeReadReceiptCommit,
  useExchangeReadReceiptState,
} from "./host/use-exchange-read-receipts.js";
import {
  createExchangeInputToolCloseCommand,
  createExchangeInputToolCommands,
  useExchangeDictationState,
  useExchangeInputMediaState,
  useExchangeInputToolCommit,
  useExchangeNativeInputState,
} from "./host/use-exchange-input-tools.js";
import {
  createExchangeReferenceCommands,
  useExchangeQuoteRevealState,
  useExchangeQuoteRevealCommit,
} from "./host/exchange-reference-commands.js";
import {
  createPrivateProjectConversationScope,
  projectConversationDraftPresence,
  startedProjectConversationIds,
  useCommittedConversationDraftRetirement,
  usePrivateConversationHistorySelection,
  usePrivateProjectContentScope,
} from "./host/private-project-conversation-scope.js";

type View = WorkSurfaceView;
import {
  scriptOutputLocation,
  type ScriptOutput,
} from "../../../packages/core/src/script-delivery.js";

const emptyDraft: InputDraft = { body: "", selection: "", revision: null };
function getViewLabels(): Record<View, string> {
  return {
    dialogue: t("shell.view.dialogue"),
    inbox: t("shell.view.inbox"),
    content: t("shell.view.content"),
    desk: t("shell.view.desk"),
    projects: t("shell.view.projects"),
  };
}
export function App() {
  useLocale();
  const client = useWorkspace();
  const cloudBridge =
    typeof window !== "undefined" ? window.morphzDesktop?.cloud : undefined;
  const [desktopCloudState, setDesktopCloudState] =
    useState<DesktopCloudState | null>(null);
  const [freshWelcomePending, setFreshWelcomePending] = useState(() =>
    Boolean(cloudBridge?.initialWelcomePending),
  );
  const [historyWaitCapped, setHistoryWaitCapped] = useState(false);
  const appSplashActive = useStartupSplashActive();
  useEffect(() => {
    if (!client.boot || !client.initialHistoryPending) {
      setHistoryWaitCapped(false);
      return;
    }
    const timer = window.setTimeout(() => setHistoryWaitCapped(true), 2200);
    return () => window.clearTimeout(timer);
  }, [Boolean(client.boot), client.initialHistoryPending]);
  const [systemDark, setSystemDark] = useState(() =>
    typeof window !== "undefined"
      ? window.matchMedia?.("(prefers-color-scheme: dark)")?.matches === true
      : false,
  );
  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const sync = () => setSystemDark(mq.matches);
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, []);
  const [appearanceHint, setAppearanceHint] = useState(readAppearanceHint);
  useEffect(() => {
    if (typeof window === "undefined") return;
    const syncHint = () => setAppearanceHint(readAppearanceHint());
    const storageChanged = (event: StorageEvent) => {
      if (event.key === null || event.key === APPEARANCE_HINT_KEY) syncHint();
    };
    window.addEventListener("morphz:appearance-hint-changed", syncHint);
    window.addEventListener("storage", storageChanged);
    return () => {
      window.removeEventListener("morphz:appearance-hint-changed", syncHint);
      window.removeEventListener("storage", storageChanged);
    };
  }, []);
  const splashTheme: "dark" | "light" = freshWelcomePending
    ? "dark"
    : resolveSplashTheme(appearanceHint ?? (systemDark ? "dark" : "light"));
  const splashReady =
    Boolean(client.boot) && (!client.initialHistoryPending || historyWaitCapped);
  useEffect(() => {
    if (typeof window === "undefined" || typeof document === "undefined") return;
    const vv = window.visualViewport;
    const root = document.documentElement;
    let rafId: number | undefined;
    const timers: number[] = [];
    let wasKeyboardOpen = false;
    const setProp = (name: string, value: string) => {
      if (root.style.getPropertyValue(name) !== value) {
        root.style.setProperty(name, value);
      }
    };
    const clearTimers = () => {
      if (rafId !== undefined) {
        cancelAnimationFrame(rafId);
        rafId = undefined;
      }
      while (timers.length > 0) {
        window.clearTimeout(timers.pop());
      }
    };
    const isEditableActive = () => {
      const active = document.activeElement;
      if (!(active instanceof HTMLElement)) return false;
      if (active.tagName === "TEXTAREA" || active.isContentEditable) return true;
      if (active instanceof HTMLInputElement) {
        return ![
          "button",
          "checkbox",
          "color",
          "file",
          "hidden",
          "image",
          "radio",
          "range",
          "reset",
          "submit",
        ].includes(active.type);
      }
      return false;
    };
    const syncViewport = () => {
      if (window.innerWidth > 560) {
        clearTimers();
        wasKeyboardOpen = false;
        root.style.removeProperty("--visual-viewport-height");
        root.style.removeProperty("--visual-viewport-offset-top");
        root.style.removeProperty("--visual-viewport-bottom-inset");
        delete root.dataset.keyboardOpen;
        return;
      }
      if (!vv) return;
      const zoomed = (vv.scale ?? 1) > 1.05;
      if (zoomed) {
        root.style.removeProperty("--visual-viewport-height");
        setProp("--visual-viewport-offset-top", "0px");
        setProp("--visual-viewport-bottom-inset", "0px");
      } else {
        setProp("--visual-viewport-height", `${Math.round(vv.height)}px`);
        setProp(
          "--visual-viewport-offset-top",
          `${Math.max(0, Math.round(vv.offsetTop))}px`,
        );
        setProp(
          "--visual-viewport-bottom-inset",
          `${Math.max(
            0,
            Math.round(window.innerHeight - (vv.offsetTop + vv.height)),
          )}px`,
        );
      }
      const keyboardOpen = !zoomed && window.innerHeight - vv.height > 120;
      if (keyboardOpen) {
        root.dataset.keyboardOpen = "true";
      } else {
        delete root.dataset.keyboardOpen;
        if (wasKeyboardOpen && window.scrollY > 0 && !isEditableActive()) {
          window.scrollTo(0, 0);
        }
      }
      wasKeyboardOpen = keyboardOpen;
    };
    const onFocusChange = () => {
      if (window.innerWidth > 560) return;
      clearTimers();
      syncViewport();
      rafId = requestAnimationFrame(syncViewport);
      timers.push(window.setTimeout(syncViewport, 80));
      timers.push(window.setTimeout(syncViewport, 280));
    };
    syncViewport();
    vv?.addEventListener("resize", syncViewport);
    vv?.addEventListener("scroll", syncViewport);
    window.addEventListener("resize", syncViewport);
    window.addEventListener("scroll", syncViewport, { passive: true });
    document.addEventListener("focusin", onFocusChange);
    document.addEventListener("focusout", onFocusChange);
    return () => {
      clearTimers();
      vv?.removeEventListener("resize", syncViewport);
      vv?.removeEventListener("scroll", syncViewport);
      window.removeEventListener("resize", syncViewport);
      window.removeEventListener("scroll", syncViewport);
      document.removeEventListener("focusin", onFocusChange);
      document.removeEventListener("focusout", onFocusChange);
      root.style.removeProperty("--visual-viewport-height");
      root.style.removeProperty("--visual-viewport-offset-top");
      root.style.removeProperty("--visual-viewport-bottom-inset");
      delete root.dataset.keyboardOpen;
    };
  }, []);
  useEffect(() => {
    if (!cloudBridge) return;
    let active = true;
    const syncCloudState = (next: DesktopCloudState) => {
      if (!active) return;
      writeDesktopCloudModeHint(next.mode);
      setDesktopCloudState(next);
      setFreshWelcomePending(
        Boolean(!next.lockedToArgs && next.welcomeCompleted === false),
      );
    };
    void cloudBridge
      .state()
      .then(syncCloudState)
      .catch(() => {});
    const off = cloudBridge.onState(syncCloudState);
    return () => {
      active = false;
      off();
    };
  }, [cloudBridge]);
  useEffect(() => {
    if (freshWelcomePending || typeof document === "undefined") return;
    const root = document.documentElement;
    if (root.dataset.welcomePending) {
      delete root.dataset.welcomePending;
    }
  }, [freshWelcomePending]);
  // Retain identity metadata only. Permission refresh still immediately removes
  // the protected Boot and unmounts the complete private WorkspaceApp tree.
  const currentIdentity = client.boot
    ? {
        centerId: client.boot.centerId,
        principalId: client.boot.principalId,
        csrfToken: client.boot.csrfToken,
      }
    : null;
  const [identity, setIdentity] = useState<NavigationIdentity | null>(
    currentIdentity,
  );
  const nextIdentity = client.authenticationRequired
    ? null
    : (currentIdentity ?? identity);
  if (
    identity?.centerId !== nextIdentity?.centerId ||
    identity?.principalId !== nextIdentity?.principalId ||
    identity?.csrfToken !== nextIdentity?.csrfToken
  )
    setIdentity(nextIdentity);
  const inSessionRefresh = Boolean(nextIdentity) && !client.boot;
  useLayoutEffect(() => {
    if (freshWelcomePending || appSplashActive || (client.boot && !splashReady)) {
      const dark = freshWelcomePending || splashTheme === "dark";
      syncBrowserChromeTheme(
        resolveBrowserChromeColor({
          splashActive: true,
          welcomePending: freshWelcomePending,
          effectiveDark: dark,
        }),
        {
          keepSplashPaint: true,
          colorScheme: resolveBrowserChromeScheme({
            splashActive: true,
            welcomePending: freshWelcomePending,
            effectiveDark: dark,
          }),
        },
      );
      return;
    }
    if (client.boot) return;
    if (client.authenticationRequired || client.error || inSessionRefresh) {
      const dark = inSessionRefresh ? splashTheme === "dark" : systemDark;
      syncBrowserChromeTheme(
        resolveBrowserChromeColor({
          splashActive: false,
          welcomePending: false,
          effectiveDark: dark,
        }),
        {
          keepSplashPaint: false,
          colorScheme: resolveBrowserChromeScheme({
            splashActive: false,
            welcomePending: false,
            effectiveDark: dark,
          }),
        },
      );
      return;
    }
    const dark = splashTheme === "dark";
    syncBrowserChromeTheme(
      resolveBrowserChromeColor({
        splashActive: true,
        welcomePending: false,
        effectiveDark: dark,
      }),
      {
        keepSplashPaint: true,
        colorScheme: resolveBrowserChromeScheme({
          splashActive: true,
          welcomePending: false,
          effectiveDark: dark,
        }),
      },
    );
  }, [
    freshWelcomePending,
    appSplashActive,
    splashTheme,
    systemDark,
    Boolean(client.boot),
    splashReady,
    inSessionRefresh,
    client.authenticationRequired,
    client.error,
  ]);
  if (freshWelcomePending) {
    const isMacDesktop =
      typeof navigator !== "undefined" &&
      /Electron\//.test(navigator.userAgent) &&
      /Mac|iPhone|iPad/.test(navigator.platform);
    return (
      <Suspense fallback={null}>
        <FirstLaunchWelcomeOverlay
          open
          instantReveal
          cloudState={desktopCloudState}
          isMacDesktop={isMacDesktop}
          enable3D={
            typeof window !== "undefined" && Boolean(window.morphzDesktop)
          }
          onVisualReady={() => {
            window.morphzDesktop?.signalStartupReady?.();
          }}
          onChooseLocal={async () => {
            if (cloudBridge?.completeWelcome) {
              const updated = await cloudBridge.completeWelcome("local");
              setDesktopCloudState(updated);
            }
            setFreshWelcomePending(false);
            void client.refresh();
          }}
        />
      </Suspense>
    );
  }
  if (client.authenticationRequired) {
    return <WorkspaceLogin client={client} />;
  }
  if (client.boot) {
    storageScope(client.boot.centerId, client.boot.principalId);
  }
  return (
    <>
      {!nextIdentity ? (
        <WorkspaceConnection client={client} />
      ) : (
        <WorkspaceNavigationHost
          key={JSON.stringify(nextIdentity)}
          client={client}
          identity={nextIdentity}
          initialCloudState={desktopCloudState}
          splashHolding={!splashReady || appSplashActive}
        />
      )}
      {Boolean(client.boot) && !splashReady && (
        <StartupSplashPresence
          immediate
          enable3D
          statusText={t("shell.startup.opening")}
        />
      )}
      <StartupSplashOverlay ready={splashReady} theme={splashTheme} />
    </>
  );
}
function WorkspaceConnection({
  client,
  inSessionRefresh = false,
}: {
  client: ReturnType<typeof useWorkspace>;
  inSessionRefresh?: boolean;
}) {
  useLocale();
  const cloudBridge =
    typeof window !== "undefined" ? window.morphzDesktop?.cloud : undefined;
  const [cloudState, setCloudState] = useState<DesktopCloudState | null>(null);
  const [inviteCode, setInviteCode] = useState("");
  const [cloudBusy, setCloudBusy] = useState(false);
  const [cloudError, setCloudError] = useState("");
  const isColdStartError = isColdStartErrorCode(client.errorCode);
  const [coldStartRetryCycle, setColdStartRetryCycle] = useState(0);
  const [coldStartRetryExhausted, setColdStartRetryExhausted] = useState(false);
  const [showRefreshStatus, setShowRefreshStatus] = useState(false);
  const refreshRef = useRef(client.refresh);
  refreshRef.current = client.refresh;

  useEffect(() => {
    if (!isColdStartError || client.online || client.authenticationRequired) {
      setColdStartRetryExhausted(false);
      return;
    }
    let cancelled = false;
    let attempt = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const retryDelaysMs = [1500, 2500, 4000, 5000, 5000];
    setColdStartRetryExhausted(false);
    const schedule = () => {
      if (cancelled) return;
      if (attempt >= retryDelaysMs.length) {
        setColdStartRetryExhausted(true);
        return;
      }
      const delayMs = retryDelaysMs[attempt] ?? 4000;
      attempt += 1;
      timer = setTimeout(() => {
        if (cancelled) return;
        void refreshRef.current().then((ok) => {
          if (cancelled) return;
          if (!ok) schedule();
        });
      }, delayMs);
    };
    schedule();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [
    isColdStartError,
    client.online,
    client.authenticationRequired,
    coldStartRetryCycle,
  ]);

  useEffect(() => {
    if (!cloudBridge) return;
    let active = true;
    void cloudBridge
      .state()
      .then((next) => {
        if (!active) return;
        writeDesktopCloudModeHint(next.mode);
        setCloudState(next);
      })
      .catch(() => {});
    const off = cloudBridge.onState((next) => {
      if (!active) return;
      writeDesktopCloudModeHint(next.mode);
      setCloudState(next);
    });
    return () => {
      active = false;
      off();
    };
  }, [cloudBridge]);

  const showCloudRecovery = Boolean(cloudBridge && cloudState?.mode === "cloud");
  const autoRetryingColdStart = isColdStartError && !coldStartRetryExhausted;
  const showBlockingCard = Boolean(
    (client.error && !autoRetryingColdStart) ||
      cloudError ||
      (showCloudRecovery &&
        (cloudState?.loginFlow || cloudState?.account?.inviteRequired)),
  );
  useEffect(() => {
    if (!inSessionRefresh || showBlockingCard) {
      setShowRefreshStatus(false);
      return;
    }
    const timer = window.setTimeout(() => setShowRefreshStatus(true), 300);
    return () => window.clearTimeout(timer);
  }, [inSessionRefresh, showBlockingCard]);
  const isMacDesktop =
    typeof navigator !== "undefined" &&
    /Electron\//.test(navigator.userAgent) &&
    /Mac|iPhone|iPad/.test(navigator.platform);

  if (!showBlockingCard) {
    if (inSessionRefresh) {
      return (
        <div
          className="startup-workspace-shell"
          data-desktop={isMacDesktop ? "mac" : undefined}
          data-refreshing="true"
        >
          {showRefreshStatus && (
            <div
              className="workspace-refresh-status"
              role="status"
              aria-live="polite"
            >
              <LoaderCircle
                className="connection-spinner"
                size={16}
                aria-hidden="true"
              />
              <span>{t("shell.startup.syncingWorkspace")}</span>
            </div>
          )}
        </div>
      );
    }
    return (
      <div
        className="startup-workspace-shell"
        data-desktop={isMacDesktop ? "mac" : undefined}
      >
        <StartupSplashPresence
          isMacDesktop={isMacDesktop}
          enable3D
          immediate={shouldShowImmediateSplash(cloudState?.mode)}
          statusText={
            autoRetryingColdStart
              ? t("shell.startup.wakingCloud")
              : t("shell.startup.opening")
          }
        />
      </div>
    );
  }

  return (
    <div className="connection-shell">
      <main className="connection-screen">
        <BrandMark />
        <h1>Morphz</h1>
        <p className="connection-status">
          {(!client.error || (isColdStartError && !coldStartRetryExhausted)) && (
            <LoaderCircle
              className="connection-spinner"
              size={16}
              aria-hidden="true"
            />
          )}
          <span>
            {isColdStartError
              ? coldStartRetryExhausted
                ? client.error || t("shell.startup.cloudWakeTimeout")
                : t("shell.startup.wakingCloud")
              : client.error || t("shell.startup.openingWorkspace")}
          </span>
        </p>
        {cloudError && (
          <p className="text-xs text-destructive" role="alert">
            {cloudError}
          </p>
        )}
        {client.error && (
          <div className="flex flex-wrap items-center justify-center gap-2">
            <Button
              variant="secondary"
              disabled={cloudBusy}
              onClick={() => {
                setColdStartRetryExhausted(false);
                void refreshRef.current().then((ok) => {
                  if (!ok) setColdStartRetryCycle((count) => count + 1);
                });
              }}
            >
              {t("shell.startup.retry")}
            </Button>
            {showCloudRecovery && !cloudState?.hasSession && !cloudState?.loginFlow && (
              <Button
                variant="default"
                disabled={cloudBusy}
                onClick={() => {
                  setCloudBusy(true);
                  setCloudError("");
                  void cloudBridge!
                    .startLogin()
                    .catch((e) =>
                      setCloudError(
                        e instanceof Error
                          ? e.message
                          : t("shell.startup.reloginFailed"),
                      ),
                    )
                    .finally(() => setCloudBusy(false));
                }}
              >
                {t("shell.startup.reloginCloud")}
              </Button>
            )}
            {showCloudRecovery && !cloudState?.lockedToArgs && (
              <Button
                variant="ghost"
                disabled={cloudBusy}
                onClick={() => {
                  setCloudBusy(true);
                  setCloudError("");
                  writeDesktopCloudModeHint("local");
                  void cloudBridge!
                    .switchMode("local")
                    .catch((e) =>
                      setCloudError(
                        e instanceof Error
                          ? e.message
                          : t("shell.startup.switchLocalFailed"),
                      ),
                    )
                    .finally(() => setCloudBusy(false));
                }}
              >
                {t("shell.startup.switchLocal")}
              </Button>
            )}
          </div>
        )}
        {showCloudRecovery && cloudState?.loginFlow && (
          <div className="mt-3 space-y-2 text-xs text-muted-foreground">
            <div>
              {cloudState.loginFlow.userCode
                ? t("shell.startup.githubLoginBrowserCode", {
                    code: cloudState.loginFlow.userCode,
                  })
                : t("shell.startup.githubLoginBrowser")}
            </div>
            <div className="flex justify-center gap-2">
              <Button
                size="sm"
                variant="ghost"
                onClick={() => void cloudBridge!.cancelLogin()}
              >
                {t("shell.startup.cancelLogin")}
              </Button>
            </div>
          </div>
        )}
        {showCloudRecovery && cloudState?.account?.inviteRequired && (
          <form
            className="mt-3 flex flex-wrap items-center justify-center gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              setCloudBusy(true);
              setCloudError("");
              void cloudBridge!
                .redeemInvite(inviteCode)
                .then(() => {
                  setInviteCode("");
                })
                .catch((e) =>
                  setCloudError(
                    e instanceof Error
                      ? e.message
                      : t("shell.startup.inviteActivateFailed"),
                  ),
                )
                .finally(() => setCloudBusy(false));
            }}
          >
            <Input
              aria-label={t("shell.startup.inviteCodeLabel")}
              value={inviteCode}
              onChange={(event) => setInviteCode(event.target.value)}
              placeholder="MZ-XXXX-XXXX"
              disabled={cloudBusy}
              className="max-w-[180px] font-mono uppercase"
            />
            <Button
              type="submit"
              size="sm"
              disabled={cloudBusy || !inviteCode.trim()}
            >
              {t("shell.startup.enableCloud")}
            </Button>
          </form>
        )}
      </main>
    </div>
  );
}
function WorkspaceNavigationHost({
  client,
  identity,
  initialCloudState,
  splashHolding = false,
}: {
  client: ReturnType<typeof useWorkspace>;
  identity: NavigationIdentity;
  initialCloudState?: DesktopCloudState | null;
  splashHolding?: boolean;
}) {
  const host = useWorkspaceNavigationHost({
    identity,
    getSnapshot: client.getSnapshot,
  });
  return (
    <>
      <NavigationHostLifetime host={host} />
      {client.boot ? (
        <PrivateNavigationBoundary
          client={client}
          host={host}
          initialCloudState={initialCloudState}
          splashHolding={splashHolding}
        />
      ) : (
        <WorkspaceConnection client={client} inSessionRefresh />
      )}
    </>
  );
}
function PrivateNavigationBoundary({
  client,
  host,
  initialCloudState,
  splashHolding = false,
}: {
  client: ReturnType<typeof useWorkspace>;
  host: NavigationHost;
  initialCloudState?: DesktopCloudState | null;
  splashHolding?: boolean;
}) {
  const origin = useWorkspaceNavigationOrigin(host);
  return (
    <>
      <NavigationOriginLifetime origin={origin} />
      <WorkspaceApp
        client={client}
        host={host}
        origin={origin}
        initialCloudState={initialCloudState}
        splashHolding={splashHolding}
      />
    </>
  );
}
function WorkspaceLogin({
  client,
}: {
  client: ReturnType<typeof useWorkspace>;
}) {
  useLocale();
  const [token, setToken] = useState(""),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const cloudBridge =
    typeof window !== "undefined" ? window.morphzDesktop?.cloud : undefined;
  const [cloudState, setCloudState] = useState<DesktopCloudState | null>(null);

  useEffect(() => {
    if (!cloudBridge) return;
    let active = true;
    void cloudBridge
      .state()
      .then((next) => {
        if (active) setCloudState(next);
      })
      .catch(() => {});
    const off = cloudBridge.onState((next) => {
      if (active) setCloudState(next);
    });
    return () => {
      active = false;
      off();
    };
  }, [cloudBridge]);

  const isHostedAppPath =
    typeof window !== "undefined" &&
    (window.location.pathname === "/app" ||
      window.location.pathname.startsWith("/app/"));
  const isHostedCloudWeb =
    typeof window !== "undefined" &&
    !window.morphzDesktop &&
    (isHostedAppPath ||
      window.location.hostname === "morphz.ai" ||
      window.location.hostname === "my.morphz.ai");
  if (cloudBridge && cloudState?.mode === "cloud") {
    return (
      <main className="connection-screen">
        <BrandMark />
        <h1>{t("shell.auth.sessionExpired")}</h1>
        <p className="connection-status">
          {cloudState.loginFlow
            ? cloudState.loginFlow.userCode
              ? t("shell.auth.githubAuthPendingCode", {
                  code: cloudState.loginFlow.userCode,
                })
              : t("shell.auth.githubAuthPending")
            : t("shell.auth.cloudExpiredDesc")}
        </p>
        {(error || cloudState.error || client.error) && (
          <p className="text-xs text-destructive" role="alert">
            {error || cloudState.error || client.error}
          </p>
        )}
        <div className="flex flex-wrap items-center justify-center gap-2">
          {!cloudState.loginFlow ? (
            <Button
              type="button"
              variant="primary"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                setError("");
                try {
                  setCloudState(await cloudBridge.startLogin());
                } catch (cause) {
                  setError(
                    cause instanceof Error
                      ? cause.message
                      : t("shell.auth.startCloudLoginFailed"),
                  );
                } finally {
                  setBusy(false);
                }
              }}
            >
              {t("shell.auth.loginCloudAccount")}
            </Button>
          ) : (
            <Button
              type="button"
              variant="secondary"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                try {
                  setCloudState(await cloudBridge.cancelLogin());
                } finally {
                  setBusy(false);
                }
              }}
            >
              {t("shell.startup.cancelLogin")}
            </Button>
          )}
          {!cloudState.lockedToArgs && (
            <Button
              type="button"
              variant="secondary"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                setError("");
                try {
                  writeDesktopCloudModeHint("local");
                  setCloudState(await cloudBridge.switchMode("local"));
                } catch (cause) {
                  setError(
                    cause instanceof Error
                      ? cause.message
                      : t("shell.startup.switchLocalFailed"),
                  );
                } finally {
                  setBusy(false);
                }
              }}
            >
              {t("shell.startup.switchLocal")}
            </Button>
          )}
          <Button
            type="button"
            variant="secondary"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              setError("");
              try {
                const ok = await client.refresh();
                if (!ok) {
                  setError(client.error || t("shell.auth.notRestored"));
                }
              } finally {
                setBusy(false);
              }
            }}
          >
            {busy
              ? t("shell.auth.refreshing")
              : t("shell.auth.refreshConnection")}
          </Button>
        </div>
      </main>
    );
  }
  if (isHostedCloudWeb) {
    const loginHref = isHostedAppPath
      ? `/login?next=${encodeURIComponent(window.location.pathname + window.location.search)}`
      : "/login";
    return (
      <main className="connection-screen">
        <BrandMark />
        <h1>{t("shell.auth.sessionExpired")}</h1>
        <p className="connection-status">{t("shell.auth.expiredDesc")}</p>
        {(error || client.error) && (
          <p className="text-xs text-destructive" role="alert">
            {error || client.error}
          </p>
        )}
        <div className="flex flex-wrap items-center justify-center gap-2">
          <Button
            type="button"
            variant="primary"
            disabled={busy}
            onClick={() => window.location.assign(loginHref)}
          >
            {t("shell.auth.goToLogin")}
          </Button>
          <Button
            type="button"
            variant="secondary"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              setError("");
              try {
                const ok = await client.refresh();
                if (!ok) {
                  setError(client.error || t("shell.auth.notRestored"));
                }
              } catch (cause) {
                setError(
                  cause instanceof Error
                    ? cause.message
                    : t("shell.auth.notRestored"),
                );
              } finally {
                setBusy(false);
              }
            }}
          >
            {busy
              ? t("shell.auth.refreshing")
              : t("shell.auth.refreshConnection")}
          </Button>
        </div>
      </main>
    );
  }
  if (client.errorCode === "local_web_pairing_required") {
    return (
      <main className="connection-screen">
        <BrandMark />
        <h1>{t("shell.auth.pairingRequiredTitle")}</h1>
        <p className="connection-status">
          {client.error || t("shell.auth.pairingRequiredBody")}
        </p>
        <div className="flex flex-wrap items-center justify-center gap-2">
          <Button
            type="button"
            variant="primary"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              setError("");
              try {
                const ok = await client.refresh();
                if (!ok) {
                  setError(client.error || t("shell.auth.notRestored"));
                }
              } finally {
                setBusy(false);
              }
            }}
          >
            {busy
              ? t("shell.auth.refreshing")
              : t("shell.auth.refreshConnection")}
          </Button>
        </div>
        {error && (
          <p className="text-xs text-destructive" role="alert">
            {error}
          </p>
        )}
      </main>
    );
  }
  return (
    <main className="connection-screen">
      <BrandMark />
      <h1>{t("shell.auth.loginTitle")}</h1>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError("");
          try {
            await client.login(token.trim());
            setToken("");
          } catch (e) {
            setError(
              e instanceof Error ? e.message : t("shell.auth.loginFailed"),
            );
          } finally {
            setBusy(false);
          }
        }}
      >
        <label>
          {t("shell.auth.credentialLabel")}
          <Input
            unstyled
            autoFocus
            type="password"
            autoComplete="off"
            value={token}
            onChange={(e) => setToken(e.target.value)}
            required
            maxLength={128}
          />
        </label>
        <p>{t("shell.auth.credentialHint")}</p>
        {error && <p role="alert">{error}</p>}
        <Button type="submit" variant="primary" disabled={busy || !token.trim()}>
          {busy ? t("shell.auth.loggingIn") : t("shell.auth.login")}
        </Button>
      </form>
    </main>
  );
}
function WorkspaceApp({
  client,
  host,
  origin,
  initialCloudState = null,
  splashHolding = false,
}: {
  client: ReturnType<typeof useWorkspace>;
  host: NavigationHost;
  origin: NavigationOrigin;
  initialCloudState?: DesktopCloudState | null;
  splashHolding?: boolean;
}) {
  const locale = useLocale();
  const labels = getViewLabels();
  const questionDialogs = useRef<UserInputDialogHandle>(null);
  const [questionComposerSlot, setQuestionComposerSlot] =
    useState<HTMLDivElement | null>(null);
  const deferWorkspaceMount = useStartupSplashDeferWorkspace();
  const profile = useProfile(client);
  const state = client.boot?.workspace;
  const { readLocal, writeLocal } = host.storage;
  const { prefs, recentContentVisits, navigation } = host;
  const { contentScope, setContentScope } = usePrivateProjectContentScope({
    readLocal,
  });
  const leftSidebarPreference = sidebarPreference(
    prefs.sidebarWidth,
    prefs.sidebarCompact,
  );
  const leftSidebar = useSidebarLayout(leftSidebarPreference);
  const [notificationsOpen, setNotificationsOpen] = useState(false);
  const [selectedInboxTask, setSelectedInboxTask] = useState<{
    id: string;
    seq: number;
  } | null>(null);
  const [unreadNotifications, setUnreadNotifications] = useState(0);
  const inputDictation = useExchangeDictationState();
  const { dictationControls, speechRecording, setSpeechRecording } =
    inputDictation;
  const [dismissedNoModelBanner, setDismissedNoModelBanner] = useState(false);
  const [privateNotice, setPrivateNotice] = useState(""),
    [connectionOpen, setConnectionOpen] = useState(false),
    [settingsSection, setSettingsSection] = useState<SettingsSection | null>(
      null,
    ),
    [addNodeDialogOpen, setAddNodeDialogOpen] = useState(false),
    [localUploadOpen, setLocalUploadOpen] = useState(false),
    [cloudState, setCloudState] = useState<DesktopCloudState | null>(
      initialCloudState,
    ),
    [inputErrors, setInputErrors] = useState<Record<string, string>>({});
  const [showDesktopCloudEntry, setShowDesktopCloudEntry] =
    useShowDesktopCloudEntry();
  const [previewWelcomeOpen, setPreviewWelcomeOpen] = useState(false);
  const sidebarNavRef = useRef<HTMLElement | null>(null);
  const [sidebarDragState, setSidebarDragState] =
    useState<SidebarDropIndicator | null>(null);
  const [sidebarModeMenu, setSidebarModeMenu] =
    useState<AppShortcutMenuAnchor | null>(null);
  const [archiveUndo, setArchiveUndo] = useState<{
    contentId: string;
    title: string;
    revision: number;
  } | null>(null);
  const [archiveUndoBusy, setArchiveUndoBusy] = useState(false);
  const openSidebarModeMenu = useCallback(
    (point: { x: number; y: number; target: HTMLElement }) => {
      setSidebarModeMenu({
        x: point.x,
        y: point.y,
        returnFocusTo: point.target,
        label: t("shell.sidebar.modeMenu"),
        items: [
          {
            id: "expanded",
            label: t("shell.sidebar.modeExpanded"),
            icon: <PanelLeft size={15} strokeWidth={1.85} />,
            checked: prefs.sidebar && !leftSidebar.compact,
            onSelect: () => prefer({ sidebar: true, sidebarCompact: false }),
          },
          {
            id: "compact",
            label: t("shell.sidebar.modeCompact"),
            icon: <PanelLeftDashed size={15} strokeWidth={1.85} />,
            checked: prefs.sidebar && leftSidebar.compact,
            onSelect: () => prefer({ sidebar: true, sidebarCompact: true }),
          },
          {
            id: "hidden",
            label: t("shell.sidebar.modeHidden"),
            icon: <PanelLeftClose size={15} strokeWidth={1.85} />,
            checked: !prefs.sidebar,
            onSelect: () => prefer({ sidebar: false }),
          },
        ],
      });
    },
    [leftSidebar.compact, locale, prefer, prefs.sidebar],
  );
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const settingsOriginRef = useRef<HTMLElement | null>(null);
  const openSettingsSection = useCallback((section: SettingsSection) => {
    const active = document.activeElement;
    if (
      active instanceof HTMLElement &&
      active !== document.body &&
      active !== document.documentElement
    ) {
      settingsOriginRef.current = active;
    }
    setMobileNavOpen(false);
    setSettingsSection(section);
  }, []);
  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const mq = window.matchMedia("(max-width: 560px)");
    const sync = () => {
      if (!mq.matches) setMobileNavOpen(false);
    };
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, []);
  const [cloudLoginOpen, setCloudLoginOpen] = useState(false);
  const [desktopUpdateState, setDesktopUpdateState] =
    useState<DesktopUpdateState | null>(null);
  const [tourOpen, setTourOpen] = useState(false);
  useEffect(() => {
    const updater =
      typeof window !== "undefined" ? window.morphzDesktop?.updater : undefined;
    if (!updater) return;
    let active = true;
    void updater
      .state()
      .then((next) => {
        if (active) setDesktopUpdateState(next);
      })
      .catch(() => {});
    const offState = updater.onState((next) => {
      if (active) setDesktopUpdateState(next);
    });
    const offMenuCheck = updater.onMenuCheck(() => {
      if (!active) return;
      openSettingsSection("system");
    });
    return () => {
      active = false;
      offState();
      offMenuCheck();
    };
  }, []);
  const autoTourTriggeredRef = useRef(false);
  useEffect(() => {
    const cloudBridge =
      typeof window !== "undefined" ? window.morphzDesktop?.cloud : undefined;
    if (!cloudBridge) return;
    let active = true;
    void cloudBridge
      .state()
      .then((next) => {
        if (!active) return;
        writeDesktopCloudModeHint(next.mode);
        setCloudState(next);
      })
      .catch(() => {});
    const off = cloudBridge.onState((next) => {
      if (!active) return;
      writeDesktopCloudModeHint(next.mode);
      setCloudState(next);
    });
    return () => {
      active = false;
      off();
    };
  }, []);
  const inputMedia = useExchangeInputMediaState();
  const { uploadingDrafts, speech, capture } = inputMedia;
  const subjectInspection = useSubjectInspectionState(),
    { executions, setExecutions, understandingOpen, setUnderstandingOpen } =
      subjectInspection,
    [searchOpen, setSearchOpen] = useState(false),
    [toolbarTarget, setToolbarTarget] = useState<HTMLDivElement | null>(null),
    [detailToolbarTarget, setDetailToolbarTarget] =
      useState<HTMLDivElement | null>(null),
    [pageToolbarTarget, setPageToolbarTarget] = useState<HTMLDivElement | null>(
      null,
    ),
    [creating, setCreating] = useState<"document" | "project" | null>(null),
    [sending, setSending] = useState(false),
    [readAloud, setReadAloud] = useState<{
      scope: { projectId: string; artifactId: string; revision: number };
      text: string;
      title: string;
      requestId: number;
    } | null>(null);
  const readAloudSeq = useRef(0);
  useEffect(() => {
    setReadAloud(null);
  }, [client.boot?.csrfToken]);
  const notice = host.persistenceNotice || privateNotice;
  function setNotice(message: string) {
    if (!origin.isActive()) return;
    host.dismissPersistenceNotice();
    setPrivateNotice(message);
  }
  const transientNotice =
    !host.persistenceNotice && isTransientConfirmationNotice(privateNotice)
      ? privateNotice
      : "";
  const persistentNotice =
    host.persistenceNotice || (transientNotice ? "" : privateNotice);
  const inputDraftState = useExchangeInputDraftState({ readLocal, writeLocal });
  const drafts = inputDraftState.value;
  const conversationDraftState = useExchangeConversationDraftState({
    readLocal,
    writeLocal,
  });
  const conversationDrafts = conversationDraftState.value;
  const [projectAction, setProjectAction] = useState<{
    project: Project;
    action: ProjectAction;
  } | null>(null);
  const [projectDirectoryVersion, setProjectDirectoryVersion] = useState(0);
  const [creatingProject, setCreatingProject] = useState(false);
  const [associationPrompt, setAssociationPrompt] = useState<{
    request: ProjectAssociationRequest;
    resolve: (outcome: ProjectAssociationOutcome) => void;
  } | null>(null);
  const [writingTarget, setWritingTarget] = useState<{
    artifactId: string;
    requestId: string;
  } | null>(null);
  function requestProjectAssociation(request: ProjectAssociationRequest) {
    return new Promise<ProjectAssociationOutcome>((resolve) => {
      setAssociationPrompt((current) => {
        if (current) current.resolve({ status: "cancelled" });
        return { request, resolve };
      });
    });
  }
  const discardedDraftState = useExchangeDiscardedDraftState({
    readLocal,
    writeLocal,
  });
  const discardedDrafts = discardedDraftState.value;
  const manageProject = (project: Project, action: ProjectAction) =>
    setProjectAction({ project, action });
  const sendPending = useRef(false);
  const lastOrdinaryInput = useRef<{ key: string; id: string } | undefined>(undefined);
  const { quoteReveal, setQuoteReveal } = useExchangeQuoteRevealState();
  const draftCommands = createExchangeDraftCommands({
    inputs: inputDraftState,
    conversations: conversationDraftState,
    discarded: discardedDraftState,
    storage: { readLocal, writeLocal },
    onNotice: setNotice,
  });
  const writeDrafts = createCognitiveDraftWriter({
    writeInputs: draftCommands.writeInputs,
    captureScope: () =>
      cognitiveSurface ? { key: contextKey, surface: cognitiveSurface } : null,
    onError: setNotice,
  });
  const startedConversations = startedProjectConversationIds({ state, client });
  useCommittedConversationDraftRetirement(draftCommands, state);
  const projectMetrics = useMemo(() => {
    const metrics = projectDirectoryMetrics(
      state!,
      client.boot!.runtime.messages,
    );
    for (const count of client.taskCounts) {
      const project = metrics.get(count.projectId);
      if (project) {
        project.pendingTasks = count.pending;
        if (count.latestActivityAt > project.activityAt)
          project.activityAt = count.latestActivityAt;
      }
    }
    for (const count of client.contentCounts) {
      const project = metrics.get(count.projectId);
      if (project && count.latestActivityAt > project.activityAt)
        project.activityAt = count.latestActivityAt;
    }
    return metrics;
  }, [
    state,
    client.boot?.runtime.messages,
    client.taskCounts,
    client.contentCounts,
  ]);
  const projectActivityAt = (project: Project) => {
    const local =
      projectMetrics.get(project.id)?.activityAt ??
      project.updatedAt ??
      project.createdAt;
    const runtime = client.boot!.activityByProject[project.id] ?? "";
    return local > runtime ? local : runtime;
  };
  const hasConversationDraft = projectConversationDraftPresence({
    state,
    client,
    drafts,
  });
  const {
    openingObject,
    restoredPlace,
    trail,
    websiteIntent,
    navigationGeneration,
    setExplicitWebsiteIntent: setWebsiteIntent,
  } = navigation;
  const renderNavigation = navigationGeneration.current;
  // An explicit open reserves a navigation intent before its authorized read.
  // Keep the current page's read witness until a location is actually committed;
  // otherwise beginOpen would re-read that page and temporarily retarget drafts.
  const cognitiveLocationKey = JSON.stringify(prefs.cognitiveLocation ?? null);
  const cognitiveReadNavigation = useRef({
    key: cognitiveLocationKey,
    epoch: renderNavigation,
  });
  if (cognitiveReadNavigation.current.key !== cognitiveLocationKey)
    cognitiveReadNavigation.current = {
      key: cognitiveLocationKey,
      epoch: renderNavigation,
    };
  const cognitiveIdentity = {
    centerId: client.boot!.centerId,
    principalId: client.boot!.principalId,
    csrfToken: client.boot!.csrfToken,
  };
  const cognitiveIdentityScopeKey = JSON.stringify([
    cognitiveIdentity.centerId,
    cognitiveIdentity.principalId,
    cognitiveIdentity.csrfToken,
  ]);
  const cognitive = useCognitiveOriginal({
    location: prefs.cognitiveLocation,
    identity: cognitiveIdentity,
    navigationEpoch: cognitiveReadNavigation.current.epoch,
    isCurrent: () => origin.isActive() && !!host.currentProjection(),
  });
  type WarmCognitiveSlot = {
    readonly id: string;
    readonly key: string;
    readonly location: Extract<CognitiveNavigationLocation, { kind: "view" }>;
    readonly epoch: number;
    readonly entryKey: string;
    readonly scope: string;
  };
  const MAX_WARM_COGNITIVE_SLOTS = 4;
  const [warmCognitiveSlots, setWarmCognitiveSlots] = useState<
    Array<WarmCognitiveSlot | null>
  >(() => [null, null, null, null]);
  const warmSlotLastUsedRef = useRef<Record<string, number>>({});
  const activeWarmDesiredKey =
    prefs.cognitiveLocation?.kind === "view" ? cognitiveLocationKey : null;
  const scopedWarmSlots = warmCognitiveSlots.map((slot) =>
    slot && slot.scope === cognitiveIdentityScopeKey ? slot : null,
  );
  const activeWarmSlotIndex = activeWarmDesiredKey
    ? scopedWarmSlots.findIndex((slot) => slot?.key === activeWarmDesiredKey)
    : -1;
  const warmIsCurrent = () => origin.isActive() && !!host.currentProjection();
  const warmView0 = useCognitiveView({
    location: scopedWarmSlots[0]?.location ?? null,
    identity: cognitiveIdentity,
    navigationEpoch: scopedWarmSlots[0]?.epoch ?? 0,
    isCurrent: warmIsCurrent,
    hintRevision: client.workspaceChangeRevision,
  });
  const warmView1 = useCognitiveView({
    location: scopedWarmSlots[1]?.location ?? null,
    identity: cognitiveIdentity,
    navigationEpoch: scopedWarmSlots[1]?.epoch ?? 0,
    isCurrent: warmIsCurrent,
    hintRevision: client.workspaceChangeRevision,
  });
  const warmView2 = useCognitiveView({
    location: scopedWarmSlots[2]?.location ?? null,
    identity: cognitiveIdentity,
    navigationEpoch: scopedWarmSlots[2]?.epoch ?? 0,
    isCurrent: warmIsCurrent,
    hintRevision: client.workspaceChangeRevision,
  });
  const warmView3 = useCognitiveView({
    location: scopedWarmSlots[3]?.location ?? null,
    identity: cognitiveIdentity,
    navigationEpoch: scopedWarmSlots[3]?.epoch ?? 0,
    isCurrent: warmIsCurrent,
    hintRevision: client.workspaceChangeRevision,
  });
  const warmViews = [warmView0, warmView1, warmView2, warmView3] as const;
  const idleCognitiveView: typeof warmView0 = {
    requested: false,
    blocked: false,
    status: "idle",
    value: null,
    location: null,
    message: "",
    reload() {},
    captureLease: () => null,
  };
  const cognitiveView =
    activeWarmSlotIndex >= 0
      ? warmViews[activeWarmSlotIndex]!
      : activeWarmDesiredKey
        ? { ...idleCognitiveView, requested: true, blocked: true, status: "loading" as const }
        : idleCognitiveView;
  useLayoutEffect(() => {
    setWarmCognitiveSlots((prev) => {
      let changed = false;
      const next = prev.map((slot) => {
        if (slot && slot.scope !== cognitiveIdentityScopeKey) {
          delete warmSlotLastUsedRef.current[slot.id];
          changed = true;
          return null;
        }
        return slot;
      });
      if (prefs.cognitiveLocation?.kind === "view") {
        const key = cognitiveLocationKey;
        const existingIdx = next.findIndex((slot) => slot?.key === key);
        if (existingIdx >= 0) {
          warmSlotLastUsedRef.current[next[existingIdx]!.id] = Date.now();
          return changed ? next : prev;
        }
        let targetIdx = next.findIndex((slot) => slot === null);
        if (targetIdx < 0) {
          let oldestIdx = 0;
          let oldestAt = Infinity;
          for (let i = 0; i < MAX_WARM_COGNITIVE_SLOTS; i++) {
            const candidate = next[i];
            if (!candidate) {
              oldestIdx = i;
              break;
            }
            const usedAt = warmSlotLastUsedRef.current[candidate.id] ?? 0;
            if (usedAt < oldestAt) {
              oldestAt = usedAt;
              oldestIdx = i;
            }
          }
          const evicted = next[oldestIdx];
          if (evicted) delete warmSlotLastUsedRef.current[evicted.id];
          targetIdx = oldestIdx;
        }
        const slotId = crypto.randomUUID();
        warmSlotLastUsedRef.current[slotId] = Date.now();
        next[targetIdx] = {
          id: slotId,
          key,
          location: prefs.cognitiveLocation,
          epoch: cognitiveReadNavigation.current.epoch,
          entryKey: cognitiveEntryKeyForSlot(prefs.cognitiveLocation.slot),
          scope: cognitiveIdentityScopeKey,
        };
        changed = true;
      }
      return changed ? next : prev;
    });
  }, [
    cognitiveIdentityScopeKey,
    cognitiveLocationKey,
    prefs.cognitiveLocation,
  ]);
  const evictWarmCognitiveEntry = useCallback((entryKey: string) => {
    setWarmCognitiveSlots((prev) => {
      let changed = false;
      const next = prev.map((slot) => {
        if (slot && slot.entryKey === entryKey) {
          delete warmSlotLastUsedRef.current[slot.id];
          changed = true;
          return null;
        }
        return slot;
      });
      return changed ? next : prev;
    });
  }, []);
  const cognitiveStorageScope = `${client.boot!.centerId}:${client.boot!.principalId}`;
  const [runningCognitiveStore, setRunningCognitiveStore] = useState<{
    scope: string;
    views: LocalRunningCognitiveView[];
  }>(() => ({
    scope: cognitiveStorageScope,
    views: readLocalRunningCognitiveViews(cognitiveStorageScope),
  }));
  const runningCognitiveViews =
    runningCognitiveStore.scope === cognitiveStorageScope
      ? runningCognitiveStore.views
      : readLocalRunningCognitiveViews(cognitiveStorageScope);
  useEffect(() => {
    setRunningCognitiveStore((prev) =>
      prev.scope === cognitiveStorageScope
        ? prev
        : {
            scope: cognitiveStorageScope,
            views: readLocalRunningCognitiveViews(cognitiveStorageScope),
          },
    );
  }, [cognitiveStorageScope]);
  const recordRunningCognitiveView = useCallback(
    (
      slot: LocalRunningCognitiveViewSlot,
      options?: { now?: string; enteredFromDeskLauncher?: boolean },
    ) => {
      const next = recordLocalRunningCognitiveView(
        cognitiveStorageScope,
        slot,
        options,
      );
      setRunningCognitiveStore({ scope: cognitiveStorageScope, views: next });
    },
    [cognitiveStorageScope],
  );
  const removeRunningCognitiveView = useCallback(
    (key: string) => {
      const next = removeLocalRunningCognitiveView(cognitiveStorageScope, key);
      setRunningCognitiveStore({ scope: cognitiveStorageScope, views: next });
    },
    [cognitiveStorageScope],
  );
  useEffect(() => {
    let evictIds: string[] | null = null;
    for (let i = 0; i < MAX_WARM_COGNITIVE_SLOTS; i++) {
      const slot = scopedWarmSlots[i];
      const view = warmViews[i]!;
      if (!slot) continue;
      if (view.status === "ready" && view.value) {
        const runningSlot: LocalRunningCognitiveViewSlot = {
          projectId: view.value.binding.projectId,
          appId: view.value.authority.appId,
          version: view.value.authority.version,
          expectedDefinitionHash: view.value.authority.definitionHash,
        };
        const key = cognitiveEntryKeyForSlot(runningSlot);
        const existing = runningCognitiveViews.find((v) => v.key === key);
        if (!existing || !sameCognitiveViewSlot(existing.slot, runningSlot)) {
          recordRunningCognitiveView(runningSlot);
        }
      } else if (
        view.status === "closed" ||
        view.status === "absent" ||
        view.status === "unbound"
      ) {
        const key = cognitiveEntryKeyForSlot(slot.location.slot);
        if (runningCognitiveViews.some((v) => v.key === key)) {
          removeRunningCognitiveView(key);
        }
        if (i !== activeWarmSlotIndex) {
          if (!evictIds) evictIds = [];
          evictIds.push(slot.id);
        }
      }
    }
    if (evictIds && evictIds.length > 0) {
      const dropSet = new Set(evictIds);
      setWarmCognitiveSlots((prev) =>
        prev.map((slot) => {
          if (slot && dropSet.has(slot.id)) {
            delete warmSlotLastUsedRef.current[slot.id];
            return null;
          }
          return slot;
        }),
      );
    }
  }, [
    warmView0.status,
    warmView0.value,
    warmView1.status,
    warmView1.value,
    warmView2.status,
    warmView2.value,
    warmView3.status,
    warmView3.value,
    activeWarmSlotIndex,
    runningCognitiveViews,
    recordRunningCognitiveView,
    removeRunningCognitiveView,
  ]);
  const cognitiveRequested = cognitive.requested || cognitiveView.requested;
  const cognitiveSurface = cognitive.value
    ? { kind: "original" as const, locator: cognitive.value.locator }
    : cognitiveView.value
      ? {
          kind: "view" as const,
          projectId: cognitiveView.value.binding.projectId,
          viewId: cognitiveView.value.view.id,
          connectionId: cognitiveView.value.binding.connectionId,
          authority: cognitiveView.value.authority,
        }
      : null;
  const cognitiveOpen = useRef<{
    abort: AbortController;
    generation: number;
    active: boolean;
    publication?: {
      value: CognitiveOriginal;
      location: Extract<CognitiveNavigationLocation, { kind: "original" }>;
      epoch: number;
      committed: boolean;
    };
  } | null>(null);
  useLayoutEffect(() => {
    const pending = cognitiveOpen.current;
    if (pending && !navigation.isCurrent(pending.generation))
      pending.abort.abort();
  }, [renderNavigation]);
  useLayoutEffect(() => () => cognitiveOpen.current?.abort.abort(), []);
  const cognitiveInputBlocked =
    cognitive.blocked ||
    cognitiveView.blocked ||
    // The navigation owner publishes read completion. A mutable pending-read
    // ref cannot unblock a committed render when the destination preserves the
    // caller's full-history view and no subsequent state update is scheduled.
    openingObject;
  const [browserPage, setBrowserPage] = useState<BrowserView | null>(null);
  const [terminalContext, setTerminalContext] =
    useState<TerminalContext | null>(null);
  const [attachmentSlot, setAttachmentSlot] = useState<HTMLDivElement | null>(
    null,
  );
  const [dictationSlot, setDictationSlot] = useState<HTMLDivElement | null>(
    null,
  );
  const input = useRef<HTMLTextAreaElement>(null),
    exchange = useRef<HTMLDivElement>(null),
    main = useRef<HTMLElement>(null),
    toggle = useRef<HTMLButtonElement>(null),
    file = useRef<HTMLInputElement>(null);
  // A private publication witness, not a render snapshot or a navigation ACK.
  // The acquired original and exact candidate location must be the objects
  // actually committed by this App's original reader branch and live main.
  useLayoutEffect(() => {
    const pending = cognitiveOpen.current;
    const expected = pending?.publication;
    if (
      !pending?.active ||
      !expected ||
      pending.abort.signal.aborted ||
      !origin.isActive() ||
      !host.currentProjection() ||
      !navigation.isCurrent(pending.generation) ||
      prefs.cognitiveLocation !== expected.location ||
      cognitive.value !== expected.value ||
      !cognitive.requested ||
      cognitiveReadNavigation.current.epoch !== expected.epoch ||
      !main.current?.isConnected ||
      main.current.hidden ||
      !main.current.querySelector("article.object-paper")
    )
      return;
    expected.committed = true;
  });
  const [importing, setImporting] = useState(false);
  const [compact, setCompact] = useState(
      () => matchMedia("(max-width:850px)").matches,
    ),
    subjectCollaboration = useSubjectCollaborationState();
  const { mobileCollaboration, setMobileCollaboration } = subjectCollaboration;
  useEffect(() => {
    const media = matchMedia("(max-width:850px)");
    const changed = () => {
      setCompact(media.matches);
      setMobileCollaboration(false);
    };
    media.addEventListener("change", changed);
    return () => media.removeEventListener("change", changed);
  }, []);
  const [channelOnboarding, setChannelOnboarding] = useState<{
    channel?: ChannelKind;
    account?: ChannelAccountView | null;
  } | null>(null);
  const [channelListVersion, setChannelListVersion] = useState(0);
  const [retryingDeliveryIds, setRetryingDeliveryIds] = useState<Set<string>>(
    () => new Set(),
  );
  const channelListRevision =
    client.domainChangeRevisions.channels + channelListVersion;
  const personalSpace = (kind: "desk" | "inbox" | "dialogue") =>
    state?.projects.find(
      (p) => p.kind === kind && p.ownerPrincipalId === client.boot!.principalId,
    );
  const [collaboratorView, setCollaboratorView] = useState<{
    collaboratorId: string | null;
    tab: "chat" | "tasks" | "settings";
  }>({ collaboratorId: null, tab: "chat" });
  const selectedActiveCollaborator = collaboratorView.collaboratorId
    ? (client.collaborators.find(
        (item) =>
          item.id === collaboratorView.collaboratorId &&
          item.status === "active",
      ) ?? null)
    : null;
  const [collaboratorCreateNonce, setCollaboratorCreateNonce] = useState(0);
  const [discoverableToolsCount, setDiscoverableToolsCount] = useState<
    number | undefined
  >(undefined);
  const dialogueSpace = personalSpace("dialogue");
  const rawDialogueChannelId =
    prefs.view === "dialogue" &&
    dialogueSpace &&
    prefs.selectedConversations?.[dialogueSpace.id] &&
    prefs.selectedConversations[dialogueSpace.id] !== dialogueSpace.id
      ? prefs.selectedConversations[dialogueSpace.id]!
      : null;
  const selectedDialogueChannelId =
    rawDialogueChannelId && !isCollaboratorConversationId(rawDialogueChannelId)
      ? rawDialogueChannelId
      : null;
  const {
    account: activeChannelAccount,
    applyAccount: applyActiveChannelAccount,
  } = useActiveChannelAccount({
    conversationId: selectedDialogueChannelId,
    revision: channelListRevision,
  });
  const activeChannelConversation = useMemo(
    () =>
      activeChannelAccount
        ? {
            id: activeChannelAccount.conversationId,
            projectId: activeChannelAccount.projectId,
            title: activeChannelAccount.displayName,
            revision: 1,
            createdAt: activeChannelAccount.createdAt,
            updatedAt: activeChannelAccount.updatedAt,
            archivedAt: null,
          }
        : null,
    [activeChannelAccount],
  );
  const {
    deliveryMap: channelDeliveryMap,
    applyDelivery: applyChannelDelivery,
  } = useChannelDeliveries({
    accountId: activeChannelAccount?.accountId ?? null,
    revision: channelListRevision,
  });
  const codeProjectStore = useMemo(
    () =>
      createCodeAppPrivateStore(
        client.boot!.centerId,
        client.boot!.principalId,
      ),
    [client.boot!.centerId, client.boot!.principalId],
  );
  const lastCodeProjectSchema = useMemo(
    () => z.object({ projectId: z.string().min(1).max(128) }).strict(),
    [],
  );
  const pinnedCodeProjectsSchema = useMemo(
    () => z.array(z.string().min(1).max(128)).max(64),
    [],
  );
  const [selectedCodeProjectId, setSelectedCodeProjectId] = useState<string | null>(
    () => {
      const lastId =
        codeProjectStore.get("last-code-project", lastCodeProjectSchema)
          ?.projectId ?? null;
      if (!lastId) return null;
      const pinned =
        codeProjectStore.get("pinned-code-projects", pinnedCodeProjectsSchema) ??
        [];
      return pinned.includes(lastId) ? lastId : null;
    },
  );
  useEffect(() => {
    const lastId =
      codeProjectStore.get("last-code-project", lastCodeProjectSchema)
        ?.projectId ?? null;
    const pinned =
      codeProjectStore.get("pinned-code-projects", pinnedCodeProjectsSchema) ??
      [];
    setSelectedCodeProjectId(
      lastId && pinned.includes(lastId) ? lastId : null,
    );
  }, [codeProjectStore, lastCodeProjectSchema, pinnedCodeProjectsSchema]);
  const selectCodeProject = useCallback(
    (nextId: string | null) => {
      setSelectedCodeProjectId(nextId);
      if (nextId) {
        codeProjectStore.set(
          "last-code-project",
          { projectId: nextId },
          lastCodeProjectSchema,
        );
      } else {
        codeProjectStore.remove("last-code-project");
      }
    },
    [codeProjectStore, lastCodeProjectSchema],
  );
  const activeLocalDocument =
    prefs.localDocument && isLocalDocumentsAvailable()
      ? prefs.localDocument
      : null;
  const workSurface = deriveWorkSurface({
    state,
    prefs,
    principalId: client.boot!.principalId,
    teamAuthentication: client.boot!.capabilities.teamAuthentication,
    scriptLibrary: client.boot!.scriptLibrary,
    contentScope,
    conversationDrafts,
    activeChannelConversation,
    activeCollaboratorId: selectedActiveCollaborator?.id ?? null,
    activeCodeProjectId: selectedCodeProjectId,
    activeLocalDocumentId: activeLocalDocument?.localDocId ?? null,
    restoredPlace,
    cognitiveSurface,
  });
  const {
    navigationProject,
    deliveredScript,
    project,
    codeProject,
    sharedDefault,
    defaultConversation,
    applicationWorkspaceOpen,
    activeId,
    activeInstance,
    immersiveApplication,
    artifact,
    selectedConversation,
    selectedDraft,
    conversationId,
    conversationProjectId,
    directoryScope,
    contextKey,
    dialogueCanvas,
  } = workSurface;
  const codeActiveProject = codeProject ?? project;
  const [openingHint, setOpeningHint] = useState<{
    id?: string;
    title: string;
    kind?: string;
  } | null>(null);
  const [showOpeningSheet, setShowOpeningSheet] = useState(false);
  const openingBaselineRef = useRef<{
    artifactId: string | null;
    notice: string;
    activeAppId: string | null;
    hadOpeningObject: boolean;
  } | null>(null);
  const beginOpeningHint = useCallback(
    (hint: { id?: string; title: string; kind?: string }) => {
      openingBaselineRef.current = {
        artifactId: artifact?.id ?? null,
        notice,
        activeAppId: activeInstance?.applicationId ?? null,
        hadOpeningObject: openingObject,
      };
      setOpeningHint(hint);
    },
    [artifact?.id, notice, activeInstance?.applicationId, openingObject],
  );
  const isOpening = openingObject || openingHint !== null;
  useEffect(() => {
    if (!openingHint) {
      openingBaselineRef.current = null;
      return;
    }
    const baseline = openingBaselineRef.current;
    if (baseline && openingObject && !baseline.hadOpeningObject) {
      baseline.hadOpeningObject = true;
    }
    const arrivedTarget =
      Boolean(openingHint.id && artifact?.id === openingHint.id) ||
      Boolean(baseline && baseline.hadOpeningObject && !openingObject) ||
      Boolean(baseline && notice !== baseline.notice) ||
      Boolean(
        baseline &&
          activeInstance?.applicationId === "morphz.script-studio" &&
          baseline.activeAppId !== "morphz.script-studio",
      ) ||
      cognitiveRequested;
    if (arrivedTarget) {
      setOpeningHint(null);
      return;
    }
    const failsafe = window.setTimeout(() => setOpeningHint(null), 15_000);
    return () => window.clearTimeout(failsafe);
  }, [
    openingHint,
    openingObject,
    artifact?.id,
    notice,
    activeInstance?.applicationId,
    cognitiveRequested,
  ]);
  useEffect(() => {
    if (!isOpening) {
      setShowOpeningSheet(false);
      return;
    }
    const timer = window.setTimeout(() => setShowOpeningSheet(true), 140);
    return () => window.clearTimeout(timer);
  }, [isOpening]);
  const applicationDirectory =
    state && project
      ? projectApplicationPresentation({
          workspace: state,
          principalId: client.boot!.principalId,
          workspaceId: project.id,
          cognitiveCatalog: client.cognitiveAppCatalog,
          cognitiveGuiAccepted: true,
        })
      : { entries: [], quickEntries: [] };
  const cognitiveApplications = applicationDirectory.entries.filter(
    (entry) => entry.kind === "cognitive",
  );
  const inputCognitiveApplications = cognitiveApplications.filter((entry) => {
    const slots = entry.metadata.shellSlots as
      | { composer?: { association?: string } }
      | undefined;
    const association = slots?.composer?.association;
    return association === undefined || association === "app";
  });
  const eligibleApplicationDirectory = useMemo(
    () => ({
      entries: filterExperimentalPresentationEntries(
        applicationDirectory.entries,
        prefs.experimentalApps,
      ),
      quickEntries: filterExperimentalPresentationEntries(
        applicationDirectory.quickEntries,
        prefs.experimentalApps,
      ),
    }),
    [applicationDirectory, prefs.experimentalApps],
  );
  const visibleApplicationDirectory = useMemo(
    () => ({
      entries: filterInstalledApplications(
        eligibleApplicationDirectory.entries,
        prefs.uninstalledApplications,
      ),
      quickEntries: filterInstalledApplications(
        eligibleApplicationDirectory.quickEntries,
        prefs.uninstalledApplications,
      ),
    }),
    [eligibleApplicationDirectory, prefs.uninstalledApplications],
  );
  const cognitiveChoiceScopeKey = JSON.stringify([
    client.boot!.centerId,
    client.boot!.principalId,
    client.boot!.csrfToken,
    draftOwner,
    contextKey,
  ]);
  const [cognitiveChoice, setCognitiveChoice] = useState<{
    scopeKey: string;
    contextKey: string;
    entryKey?: string;
  } | null>(null);
  const cognitiveChoiceOwner = useRef({
    scopeKey: cognitiveChoiceScopeKey,
    contextKey,
    project,
    artifact,
    cognitiveSurface,
    directory: applicationDirectory,
    creationBusy:
      sending ||
      speechRecording ||
      !!uploadingDrafts[contextKey] ||
      !client.online,
  });
  const [cognitiveGuiChoice, setCognitiveGuiChoice] = useState<{
    scopeKey: string;
    entryKey: string;
  } | null>(null);
  const [manageApplicationsTrigger, setManageApplicationsTrigger] = useState(0);
  const acknowledgeManageApplications = useCallback((trigger: number) => {
    setManageApplicationsTrigger((current) => current === trigger ? 0 : current);
  }, []);
  useEffect(() => {
    if (cognitiveGuiChoice?.scopeKey !== cognitiveChoiceScopeKey)
      setCognitiveGuiChoice(null);
  }, [cognitiveGuiChoice, cognitiveChoiceScopeKey]);
  cognitiveChoiceOwner.current = {
    scopeKey: cognitiveChoiceScopeKey,
    contextKey,
    project,
    artifact,
    cognitiveSurface,
    directory: applicationDirectory,
    creationBusy:
      sending ||
      speechRecording ||
      !!uploadingDrafts[contextKey] ||
      !client.online,
  };
  const scopeMenuOrigin = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (cognitiveChoice && cognitiveChoice.scopeKey !== cognitiveChoiceScopeKey)
      setCognitiveChoice(null);
  }, [cognitiveChoice, cognitiveChoiceScopeKey]);
  const [readingSurface, setReadingSurface] = useState<ReadingSurface | null>(
    null,
  );
  const readingContextChanged = useCallback<ReadingContextChange>(
    (key, next) => {
      setReadingSurface((old) => next ?? (old?.key === key ? null : old));
    },
    [],
  );
  const readingExpected =
    !!artifact &&
    (activeInstance?.applicationId === readerApplication.id ||
      (!applicationWorkspaceOpen &&
        (prefs.readerMode || artifact.content.kind === "publication")));
  const taskListCovered =
    !!artifact ||
    !!activeLocalDocument ||
    applicationWorkspaceOpen ||
    cognitiveRequested ||
    creating === "document" ||
    exchangeVisibility(workSurface, prefs, null).historyVisible;
  const currentReading =
    readingExpected &&
    artifact &&
    readingSurface?.artifactId === artifact.id &&
    readingSurface.revision === (prefs.artifactRevision ?? artifact.revision)
      ? readingSurface
      : null;
  usePrivateConversationHistorySelection({
    client,
    selectedDraft,
    conversationProjectId,
    conversationId,
  });
  useEffect(() => {
    // A read started on another surface can invalidate a previously loaded
    // list after navigation. Reconcile that edge while the list is visible.
    if (client.tasksLoaded || taskListCovered) return;
    if (prefs.view === "inbox") void client.refreshView();
  }, [prefs.view, client.tasksLoaded, taskListCovered]);
  const directorySupported =
    !!client.boot?.capabilities.agentDirectories &&
    !!window.morphzDesktop?.directories;
  const canAuthorizeDirectories =
    // The reserved ID of an unsent conversation is only a local draft. Its
    // first input creates the authorized conversation atomically; there are
    // no directory grants to read or inherit until that commit succeeds.
    !selectedDraft &&
    !!project &&
    projectStatus(project) === "active" &&
    !selectedConversation?.archivedAt &&
    directorySupported;
  const [directoryState, setDirectoryState] = useState<DirectoryState>({
    scope: "",
    ready: false,
    grants: [],
  });
  const nativeInput = useExchangeNativeInputState();
  const { directoryPickerScope, nativeExportDialog, setNativeExportDialog } =
    nativeInput;
  function conversationKey(workspaceId: string) {
    return workSurfaceConversationId(
      workSurface,
      prefs.selectedConversations,
      workspaceId,
    );
  }
  useExchangeQuoteRevealCommit(conversationId, setQuoteReveal);
  const [conversationToolbarTarget, setConversationToolbarTarget] =
    useState<HTMLDivElement | null>(null);
  const [conversationSearchTarget, setConversationSearchTarget] =
    useState<HTMLDivElement | null>(null);
  const [libraryPicker, setLibraryPicker] = useState<{
    mode: "menu" | "at";
    trigger?: { start: number; end: number };
    query: string;
  } | null>(null);
  const exchangeController = useExchangeController({
    surface: workSurface,
    preferences: prefs,
    input,
    exchange,
    toggle,
    navigationGeneration,
    sending,
    suspended:
      dialogueCanvas ||
      !!speech ||
      !!capture ||
      searchOpen ||
      connectionOpen ||
      settingsSection !== null ||
      addNodeDialogOpen ||
      !!creating ||
      !!cognitiveChoice ||
      nativeExportDialog ||
      directoryPickerScope === directoryScope ||
      !!uploadingDrafts[contextKey] ||
      Boolean(libraryPicker),
    prefer,
    onShowInput: () => setMobileCollaboration(false),
  });
  const {
    interaction,
    view: exchangeView,
    inputVisible,
    conversationVisible,
    historyVisible,
    inputPinned,
    keepExchangeOpen,
    clearResizePreview,
    setInteraction,
    showInput,
    hideInput,
    requestConversationFocus,
    requestSentInputFocus,
    showSentInput,
    toggleInputPin,
    resize: exchangeResize,
  } = exchangeController;
  const localDocInitialRef = useRef<LocalDocumentOpenResult | null>(null);
  const localDocIdentityKey = `${client.boot?.centerId ?? ""}:${client.boot?.principalId ?? ""}`;
  const getLocalDocGeneration = useCallback(
    () => client.boot?.csrfToken,
    [client.boot?.csrfToken],
  );
  const presentLocalDocumentResult = useCallback(
    (opened: LocalDocumentOpenResult, selectedChildPath?: string) => {
      localDocInitialRef.current = opened;
      setCreating(null);
      host.recordLocalDocumentVisit({
        localDocId: opened.document.localDocId,
        projectId: opened.document.projectId,
        path: opened.document.lastKnownPath,
        title: opened.document.title,
        fileKind: opened.document.fileKind,
        entryKind: opened.document.entryKind,
      });
      prefer({
        localDocument: {
          localDocId: opened.document.localDocId,
          path: opened.document.lastKnownPath,
          entryKind: opened.document.entryKind,
          title: opened.document.title,
          ...(selectedChildPath ? { selectedChildPath } : {}),
        },
        ...(prefs.interactions?.[workSurface.exchangeKey] === "history"
          ? { interactions: { [workSurface.exchangeKey]: "recent" as const } }
          : {}),
      });
    },
    [host, prefer, prefs.interactions, setCreating, workSurface.exchangeKey],
  );
  const openLocalDocumentById = useCallback(
    async (localDocId: string): Promise<boolean> => {
      if (!isLocalDocumentsAvailable()) {
        setNotice(t("localDocs.errors.onlyOnOriginalDevice"));
        return false;
      }
      try {
        const opened = await createLocalDocumentsClient(
          () => client.boot?.csrfToken,
        ).openById(localDocId);
        presentLocalDocumentResult(opened);
        return true;
      } catch (err) {
        setNotice(
          err instanceof Error ? err.message : t("localDocs.errors.loadFailed"),
        );
        return false;
      }
    },
    [client.boot?.csrfToken, presentLocalDocumentResult, setNotice],
  );
  const openLocalDocumentLink = useCallback(
    async (request: LocalDocumentOpenRequest) => {
      if (request.localDocId) {
        await openLocalDocumentById(request.localDocId);
        return;
      }
      const api = window.morphzDesktop?.localDocuments;
      if (!api || !request.path) {
        setNotice(t("localDocs.errors.desktopOnly"));
        return;
      }
      const targetProjectId = request.projectId || project?.id || "first-project";
      try {
        const opened = await api.openLink({
          path: request.path,
          projectId: targetProjectId,
          ...(request.dirLocalDocId
            ? { dirLocalDocId: request.dirLocalDocId }
            : {}),
        });
        presentLocalDocumentResult(opened);
      } catch (err) {
        setNotice(
          err instanceof Error
            ? err.message
            : t("localDocs.errors.cannotOpenPath"),
        );
      }
    },
    [openLocalDocumentById, presentLocalDocumentResult, project?.id, setNotice],
  );
  const chooseLocalDocument = useCallback(
    async (kind: "file" | "directory") => {
      const api = window.morphzDesktop?.localDocuments;
      if (!api) {
        setNotice(t("localDocs.errors.desktopOnly"));
        return;
      }
      try {
        const opened = await api.choose(project?.id || "first-project", kind);
        if (opened) presentLocalDocumentResult(opened);
      } catch (err) {
        setNotice(
          err instanceof Error
            ? err.message
            : t("localDocs.errors.cannotOpenPath"),
        );
      }
    },
    [presentLocalDocumentResult, project?.id, setNotice],
  );
  useEffect(() => {
    const api = window.morphzDesktop?.localDocuments;
    if (!api) return;
    const offFile = api.onMenuOpenFile(() => {
      void chooseLocalDocument("file");
    });
    const offDir = api.onMenuOpenDirectory(() => {
      void chooseLocalDocument("directory");
    });
    return () => {
      offFile();
      offDir();
    };
  }, [chooseLocalDocument]);
  useEffect(() => {
    if (!localDocIdentityKey || localDocIdentityKey === ":") return;
    localDocInitialRef.current = null;
  }, [localDocIdentityKey]);
  const {
    travel,
    openObject,
    openUser,
    openReading,
    openScriptLocation,
    launchDockApplication,
    readingLibrary,
    openScriptLibrary,
    activateApplication,
    navigate,
    openBrowser,
    applicationActions,
  } = createWorkspaceNavigationCommands({
    owner: navigation,
    client,
    workspace: state,
    surface: workSurface,
    preferences: prefs,
    prefer,
    shell: {
      finishCreation: () => setCreating(null),
      dismissExecutionInspector: () => setExecutions(null),
    },
    onNotice: setNotice,
    continuation: {
      isActive: origin.isActive,
      currentProjection: host.currentProjection,
      captureCommit: host.captureCommit,
      prefer: continueNavigation,
      writePreferences: host.writePreferences,
      recordContentVisit: host.recordContentVisit,
    },
    application: {
      historyVisible,
      personalDesk: () => personalSpace("desk"),
      readCurrentInstance: (id) =>
        client
          .getSnapshot()
          ?.workspace.applicationInstances.find((i) => i.id === id),
      selectAllContent: () => setContentScope("all"),
    },
  });
  const positions = useRef(new Map<string, number>());
  const exchangePositions = useRef(new Map<string, ExchangePosition>());
  const [sourceJump, setSourceJump] = useState<{
    conversationId: string;
    messageId: string;
    token: string;
    identity: string;
  } | null>(null);
  const [revealedFollow, setRevealedFollow] = useState<Record<string, boolean>>(
    {},
  );
  const [revealNonces, setRevealNonces] = useState<Record<string, number>>({});
  const [revealedInputs, setRevealedInputs] = useState<Record<string, string>>(
    {},
  );
  const readReceiptState = useExchangeReadReceiptState({
    readStored: () => readLocal<unknown>("conversation-read-receipts", null),
    readBootstrap: () => ({
      messages: client.boot!.runtime.messages,
      outputs: client.boot!.outputs,
      scriptOutputs: client.boot!.scriptOutputs,
    }),
  });
  const { seenReplies } = readReceiptState;
  const inputs =
    state?.inputs.filter(
      (i) =>
        (!i.commentDiscussion ||
          i.commentDiscussion.publishToConversation === true) &&
        inConversation(state!, conversationId, i, sharedDefault),
    ) ?? [];
  const historyScopeKey = JSON.stringify([
    conversationProjectId,
    conversationId,
  ]);
  const openingSavedInputs = useRef({
    scope: historyScopeKey,
    ids: new Set(client.boot!.localSavedInputIds),
  });
  if (openingSavedInputs.current.scope !== historyScopeKey)
    openingSavedInputs.current = {
      scope: historyScopeKey,
      ids: new Set(client.boot!.localSavedInputIds),
    };
  const loadingConversationHistory =
    // An unsent conversation draft deliberately has no server history scope.
    // Its retained local inputs are the draft itself, not a stale history head.
    !selectedDraft &&
    (client.displayedHistoryScope?.projectId !== conversationProjectId ||
      client.displayedHistoryScope.conversationId !== conversationId);
  for (const input of inputs)
    if (client.boot!.localInputSubmissions[input.id]?.state === "sending")
      openingSavedInputs.current.ids.delete(input.id);
  // Restored failures are not a latest-history head. Wait for this exact
  // scope's first coherent read, without delaying newly staged live inputs.
  const displayedInputs = loadingConversationHistory
    ? inputs.filter((input) => !openingSavedInputs.current.ids.has(input.id))
    : inputs;
  const stream = useConversationStream(
    conversationProjectId,
    conversationId,
    client.boot!.runtime.configured &&
      !!state?.conversations.some((c) => c.id === conversationId),
  );
  const replies = useMemo(
    () =>
      state
        ? conversationMessages(
            state,
            conversationId,
            client.boot!.runtime,
            stream.messages,
            sharedDefault,
          )
        : [],
    [state, conversationId, client.boot?.runtime, stream.messages, sharedDefault],
  );
  const conversationFocus = {
    cognitiveObject: !historyVisible ? cognitive.value?.locator : undefined,
    artifactId: !historyVisible ? artifact?.id : undefined,
    applicationId:
      !historyVisible && activeInstance?.applicationId === browserApplication.id
        ? activeInstance.id
        : undefined,
  };
  const badgeRead = projectConversationReadScope({
    inputs,
    messages: replies,
    outputs: client.boot!.outputs,
    scriptOutputs: client.boot!.scriptOutputs,
    scope: { focus: conversationFocus, messageArray: "preserve-unfocused" },
  });
  const conversationRead = projectConversationReadScope({
    inputs,
    messages: replies,
    outputs: client.boot!.outputs,
    scriptOutputs: client.boot!.scriptOutputs,
    scope: { focus: {}, messageArray: "preserve-unfocused" },
  });
  const receipts = replyReceipts(
    conversationRead.messages,
    conversationRead.outputs,
    conversationRead.scriptOutputs,
  );
  const receiptVersion = JSON.stringify(receipts);
  const unseenReply = hasUnreadReplies(
    seenReplies,
    replyReceipts(
      badgeRead.messages,
      badgeRead.outputs,
      badgeRead.scriptOutputs,
    ),
  );
  const readReplies = useExchangeReadAcknowledgement(readReceiptState);
  useExchangeReadReceiptCommit(readReceiptState, {
    receipts,
    version: receiptVersion,
    persist: (seen) => writeLocal("conversation-read-receipts", seen),
    onNotice: setNotice,
  });
  useLayoutEffect(() => {
    if (deferWorkspaceMount) return;
    const element =
      main.current?.querySelector<HTMLElement>(
        ".object-surface > .library-collection .library-results, .application-pane:not([hidden]) .library-results, .application-pane:not([hidden]):not(:has(.library-results))",
      ) ?? main.current;
    element?.scrollTo({ top: positions.current.get(contextKey) ?? 0 });
    return () => {
      if (element) positions.current.set(contextKey, element.scrollTop);
    };
  }, [contextKey, activeId, deferWorkspaceMount]);
  useEffect(() => {
    document.title = `${cognitive.value?.original.title ?? cognitiveView.value?.manifest.title ?? artifact?.title ?? (prefs.view === "projects" && prefs.projectOpen ? project?.title : labels[prefs.view])} — Morphz`;
  }, [
    cognitive.value?.original.title,
    cognitiveView.value?.manifest.title,
    artifact?.title,
    project?.title,
    prefs.view,
    prefs.projectOpen,
    locale,
  ]);
  const currentContext = useRef(contextKey);
  currentContext.current = contextKey;
  // Only a committed original App render lends its current draft/navigation
  // owner to requests. The GUI keeps its immutable read owner; each request
  // captures an independent lease and the latest committed input context.
  const cognitivePublication = useRef<{
    source: CognitiveAppViewUi | null;
    view: typeof cognitiveView;
    contextKey: string;
    drafts: typeof drafts;
    writeInputs: typeof draftCommands.writeInputs;
    prepare: CognitiveBrowserRouterPorts["compose"];
    openObject: CognitiveBrowserRouterPorts["openObject"];
    location: Preferences["cognitiveLocation"];
  } | null>(null);
  useLayoutEffect(() => {
    cognitivePublication.current = {
      source: cognitiveView.value,
      view: cognitiveView,
      contextKey,
      drafts,
      writeInputs: draftCommands.writeInputs,
      prepare: (request, signal) =>
        withForegroundPublication(() => prepareCognitiveInput(request, signal)),
      openObject: (request, signal) =>
        withForegroundPublication(() =>
          openCognitiveDocumentObject(request, signal),
        ),
      location: prefs.cognitiveLocation,
    };
  });
  useLayoutEffect(
    () => () => {
      cognitivePublication.current = null;
    },
    [],
  );
  const warmCognitiveSourcesRef = useRef<Array<CognitiveAppViewUi | null>>([
    null,
    null,
    null,
    null,
  ]);
  useLayoutEffect(() => {
    warmCognitiveSourcesRef.current = [
      warmViews[0].value,
      warmViews[1].value,
      warmViews[2].value,
      warmViews[3].value,
    ];
  });
  useLayoutEffect(
    () => () => {
      warmCognitiveSourcesRef.current = [null, null, null, null];
    },
    [],
  );
  const [warmSurfaceContexts, setWarmSurfaceContexts] = useState<
    Record<string, CognitiveSurfaceContext | null>
  >({});
  const [warmInspectorPanels, setWarmInspectorPanels] = useState<
    Record<string, DeclarativeInspectorPanel | null>
  >({});
  const slotInspectorRef0 = useRef<
    ((actionId: string, itemId?: string) => void) | null
  >(null);
  const slotInspectorRef1 = useRef<
    ((actionId: string, itemId?: string) => void) | null
  >(null);
  const slotInspectorRef2 = useRef<
    ((actionId: string, itemId?: string) => void) | null
  >(null);
  const slotInspectorRef3 = useRef<
    ((actionId: string, itemId?: string) => void) | null
  >(null);
  const slotInspectorActionRefs = [
    slotInspectorRef0,
    slotInspectorRef1,
    slotInspectorRef2,
    slotInspectorRef3,
  ] as const;
  const activeWarmSlot =
    activeWarmSlotIndex >= 0 ? scopedWarmSlots[activeWarmSlotIndex] : null;
  // A pending draft or original is a lease on the foreground Document.
  // Retire its precise incarnation on navigation so its resolver and private
  // port are cancelled even if the user immediately returns to the same view.
  // Ordinary switches without a pending publication keep the Document warm.
  const pendingPublications = useRef(new Set<{ slotId: string }>());
  useLayoutEffect(() => {
    for (const pending of pendingPublications.current) {
      if (pending.slotId === activeWarmSlot?.id) continue;
      pendingPublications.current.delete(pending);
      const id = pending.slotId;
      delete warmSlotLastUsedRef.current[id];
      setWarmCognitiveSlots((slots) =>
        slots.map((slot) => (slot?.id === id ? null : slot)),
      );
    }
  }, [activeWarmSlot?.id]);
  async function withForegroundPublication<T>(publish: () => Promise<T>) {
    if (!activeWarmSlot) throw { code: "unavailable" };
    const pending = { slotId: activeWarmSlot.id };
    pendingPublications.current.add(pending);
    try {
      return await publish();
    } finally {
      pendingPublications.current.delete(pending);
    }
  }
  const cognitiveSurfaceContext = activeWarmSlot
    ? (warmSurfaceContexts[activeWarmSlot.id] ?? null)
    : null;
  const cognitiveInspectorPanel = activeWarmSlot
    ? (warmInspectorPanels[activeWarmSlot.id] ?? null)
    : null;
  const cognitiveInspectorActionRef =
    activeWarmSlotIndex >= 0
      ? slotInspectorActionRefs[activeWarmSlotIndex]!
      : slotInspectorRef0;
  const commentDiscussionsRef = useRef<{
    enabled: boolean;
    controller: typeof commentDiscussions.controller;
    unread: ReadonlyMap<string, string>;
    open: typeof commentDiscussions.open;
    openItem: typeof commentDiscussions.openItem;
    projectId: string;
    conversationId: string;
  } | null>(null);
  useEffect(() => {
    const liveIds = new Set(
      scopedWarmSlots.filter(Boolean).map((slot) => slot!.id),
    );
    setWarmSurfaceContexts((prev) => {
      const keys = Object.keys(prev);
      if (keys.every((k) => liveIds.has(k))) return prev;
      const next: Record<string, CognitiveSurfaceContext | null> = {};
      for (const k of keys) if (liveIds.has(k)) next[k] = prev[k]!;
      return next;
    });
    setWarmInspectorPanels((prev) => {
      const keys = Object.keys(prev);
      if (keys.every((k) => liveIds.has(k))) return prev;
      const next: Record<string, DeclarativeInspectorPanel | null> = {};
      for (const k of keys) if (liveIds.has(k)) next[k] = prev[k]!;
      return next;
    });
  }, [
    scopedWarmSlots[0]?.id,
    scopedWarmSlots[1]?.id,
    scopedWarmSlots[2]?.id,
    scopedWarmSlots[3]?.id,
  ]);
  const cognitiveDocumentPrivateCommit = origin.capturePrivateCommit();
  const cognitiveIdentityGeneration = client.boot!.csrfToken;
  // A close receipt can arrive after the server has retired this exact UI.
  // Keep the fence on the captured source, never on another incarnation of
  // the same app, and never make a confirmed close wait for guest requests.
  const cognitiveClosures = useRef(new WeakMap<CognitiveAppViewUi, Promise<boolean>>());
  const buildSlotCurrent = (idx: number) => {
    const view = warmViews[idx]!;
    const source = view.value;
    const lease = source ? view.captureLease(source) : null;
    return () => {
      const current = host.currentProjection();
      return (
        !!current &&
        cognitiveDocumentPrivateCommit(current) &&
        !!lease?.isCurrent() &&
        warmCognitiveSourcesRef.current[idx] === source &&
        !!source &&
        currentCognitiveViewSource(source)
      );
    };
  };
  const buildSlotRouterPorts = (
    slotCurrent: () => boolean,
    source: CognitiveAppViewUi | null,
  ): CognitiveBrowserRouterPorts => ({
    async call(method, parameters, options) {
      if (source && method === "cognitive-app-views.read-ui") {
        const closing = cognitiveClosures.current.get(source);
        if (closing && await closing) throw { code: "unavailable" };
      }
      if (!slotCurrent() || options.signal?.aborted)
        throw { code: "unavailable" };
      const value = await applicationCall(method, parameters, {
        ...options,
        identityGeneration: cognitiveIdentityGeneration,
      });
      if (!slotCurrent() || options.signal?.aborted)
        throw { code: "unavailable" };
      return value;
    },
    async compose(request, signal) {
      if (!slotCurrent() || signal.aborted) throw { code: "unavailable" };
      const owner = cognitivePublication.current;
      if (!owner) throw { code: "unavailable" };
      return owner.prepare(request, signal);
    },
    async openObject(request, signal) {
      if (!slotCurrent() || signal.aborted) throw { code: "unavailable" };
      const owner = cognitivePublication.current;
      if (!owner) throw { code: "unavailable" };
      return owner.openObject(request, signal);
    },
    async bindProject(request, signal) {
      if (!slotCurrent() || signal.aborted) throw { code: "unavailable" };
      const pending = requestProjectAssociation({
        appId: request.source.binding.appId,
        instanceId: request.source.authority.instanceId,
        resourceId: request.appObjectId,
        resourceKind: request.kind ?? "object",
        title: request.title,
        ...(request.summary !== undefined ? { summary: request.summary } : {}),
        ...(request.currentProjectId !== undefined
          ? { currentProjectId: request.currentProjectId }
          : {}),
      });
      const onAbort = () => {
        setAssociationPrompt((current) => {
          if (current) current.resolve({ status: "cancelled" });
          return null;
        });
      };
      signal.addEventListener("abort", onAbort, { once: true });
      try {
        return await pending;
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
    },
    discussionsEnabled: Boolean(client.boot?.capabilities.commentDiscussions),
    async discussions(request, signal) {
      if (!slotCurrent() || signal.aborted) throw { code: "unavailable" };
      const disc = commentDiscussionsRef.current;
      if (!disc?.enabled || !disc.projectId || !disc.conversationId) {
        return request.action === "list"
          ? { enabled: false, items: [], nextCursor: null }
          : { opened: false };
      }
      const quoteSource: Extract<TextQuoteSource, { kind: "cognitive-object" }> = {
        kind: "cognitive-object",
        projectId: disc.projectId,
        title: request.title ?? request.source.manifest.title,
        appId: request.source.binding.appId,
        objectId: request.objectId,
        versionRef: request.versionRef ?? "1",
        ...(request.label ? { label: request.label } : {}),
        ...(request.locator ? { locator: request.locator } : {}),
      };
      if (request.action === "list") {
        const raw = (await applicationCall(
          "discussions.list",
          {
            projectId: disc.projectId,
            conversationId: disc.conversationId,
            source: quoteSource,
            ...(request.before ? { before: request.before } : {}),
            limit: request.limit ?? 50,
          },
          { signal, identityGeneration: cognitiveIdentityGeneration },
        )) as {
          items: unknown[];
          nextCursor: { createdAtMicros: number; id: string } | null;
        };
        if (!slotCurrent() || signal.aborted) throw { code: "unavailable" };
        const seen = new Set<string>();
        const mapped: BrowserDiscussionSummary[] = [];
        for (const entry of raw?.items ?? []) {
          const parsed = nativeDiscussionDescriptorSchema.safeParse(entry);
          if (!parsed.success) continue;
          const desc = parsed.data;
          seen.add(desc.id);
          const loc = desc.locator ?? {};
          const rawSource =
            loc.source && typeof loc.source === "object"
              ? (loc.source as Record<string, unknown>)
              : undefined;
          let itemLocator: Record<string, unknown> | undefined;
          if (rawSource?.locator !== undefined) {
            try {
              itemLocator = parseBoundedOpaqueLocator(rawSource.locator);
            } catch {
              itemLocator = undefined;
            }
          }
          const parsedAnchor = discussionAnchorShape.safeParse(loc.anchor);
          const label =
            typeof rawSource?.label === "string"
              ? rawSource.label.slice(0, 500)
              : undefined;
          mapped.push({
            id: desc.id,
            title: desc.title.slice(0, 500),
            preview: desc.preview.slice(0, 500),
            createdAtMicros: desc.created_at_micros,
            publishToConversation: desc.publish_to_session,
            unread: disc.unread.has(desc.id),
            ...(label ? { label } : {}),
            ...(itemLocator
              ? { locator: itemLocator as BrowserDiscussionSummary["locator"] }
              : {}),
            ...(parsedAnchor.success ? { anchor: parsedAnchor.data } : {}),
          });
        }
        if (!request.before) {
          const targetKey = commentDiscussionSourceKey(quoteSource);
          for (const view of disc.controller.views.values()) {
            if (
              !view.submitted ||
              seen.has(view.id) ||
              commentDiscussionSourceKey(view.quote.source) !== targetKey
            ) {
              continue;
            }
            const viewSrc = view.quote.source;
            if (viewSrc.kind !== "cognitive-object") continue;
            seen.add(view.id);
            let localLocator: Record<string, unknown> | undefined;
            if (viewSrc.locator !== undefined) {
              try {
                localLocator = parseBoundedOpaqueLocator(viewSrc.locator);
              } catch {
                localLocator = undefined;
              }
            }
            const localAnchor = discussionAnchorShape.safeParse(
              view.quote.anchor,
            );
            mapped.unshift({
              id: view.id,
              title: (
                view.messages.find((m) => m.kind === "input")?.text ??
                view.quote.text
              ).slice(0, 500),
              preview: Array.from(view.quote.text).slice(0, 160).join(""),
              createdAtMicros: Date.now() * 1000,
              publishToConversation: view.publish,
              unread: disc.unread.has(view.id),
              ...(viewSrc.label ? { label: viewSrc.label.slice(0, 500) } : {}),
              ...(localLocator
                ? { locator: localLocator as BrowserDiscussionSummary["locator"] }
                : {}),
              ...(localAnchor.success ? { anchor: localAnchor.data } : {}),
            });
          }
        }
        return {
          enabled: true,
          items: mapped.slice(0, 50),
          nextCursor: raw?.nextCursor ?? null,
        };
      }
      const quote: TextQuote = {
        id: crypto.randomUUID(),
        source: quoteSource,
        text: request.text ?? request.title ?? request.source.manifest.title,
        comment: "",
        ...(request.anchor ? { anchor: request.anchor } : {}),
      };
      const point: QuotePoint = request.rect
        ? {
            x: request.rect.left + request.rect.width,
            y: request.rect.top + request.rect.height,
            rect: new DOMRect(
              request.rect.left,
              request.rect.top,
              request.rect.width,
              request.rect.height,
            ),
          }
        : {
            x: Math.round(window.innerWidth * 0.62),
            y: 120,
          };
      if (request.discussionId) {
        disc.openItem(request.discussionId, quote, point);
      } else {
        disc.open({ quote, point });
      }
      return { opened: true };
    },
  });
  const slotCurrentFns = [
    buildSlotCurrent(0),
    buildSlotCurrent(1),
    buildSlotCurrent(2),
    buildSlotCurrent(3),
  ] as const;
  const slotRouterPortsList = [
    buildSlotRouterPorts(slotCurrentFns[0], warmViews[0].value),
    buildSlotRouterPorts(slotCurrentFns[1], warmViews[1].value),
    buildSlotRouterPorts(slotCurrentFns[2], warmViews[2].value),
    buildSlotRouterPorts(slotCurrentFns[3], warmViews[3].value),
  ] as const;
  const place: NavigationPlace = {
    view: prefs.view,
    projectId: navigationProject?.id ?? prefs.projectId,
    projectOpen: prefs.projectOpen,
    artifactId: artifact?.id ?? null,
    artifactRevision: prefs.artifactRevision,
    artifactPage: prefs.artifactPage,
    readerMode: prefs.readerMode,
    applications: prefs.applications,
    scriptLocation: prefs.scriptLocation ?? null,
    cognitiveLocation: prefs.cognitiveLocation,
    localDocument: prefs.localDocument ?? null,
  };
  useWorkspaceNavigationCommit(navigation, { place, travel });
  useExchangeControllerFocus(exchangeController);
  useExchangeInputToolCommit(inputMedia, { contextKey, inputVisible });
  const surfaceForeground = !historyVisible && creating !== "document";
  const inspectorOwner = useInspectorOwner({
    state, storage: host.storage, foreground: surfaceForeground && !cognitiveRequested,
    instance: activeInstance, artifact, revision: prefs.artifactRevision ?? null,
    standalone: !applicationWorkspaceOpen,
    onOpenMonitor: () => selectSubjectView("monitor"),
  });
  const ownerPanel = inspectorOwner.panel;
  const requestedSubject = subjectInspectorView(prefs);
  // A saved app tab follows the single slot, even through an intermediate list page.
  const subjectView = requestedSubject === "monitor" || requestedSubject === "annotations"
    ? ownerPanel ?? "activity"
    : requestedSubject;
  const collaborationVisible =
    !!artifact &&
    subjectCollaborationVisible({
      executions,
      subjectView,
      understandingOpen,
      artifact,
      compact,
      mobileCollaboration,
      preferences: prefs,
    });
  const { annotationResult, setAnnotationRefresh } = useObjectAnnotations({
    artifact,
    collaborationVisible,
    client,
  });
  const { ref: inspectorWorkspace, layout: rightInspector } =
    useInspectorLayout(prefs.inspectorWidth ?? prefs.executionWidth ?? 340);
  const [marksRefreshKey, setMarksRefreshKey] = useState(0);
  const markJumpRef = useRef<((markId: string) => void) | null>(null);
  const inspectorOpen = subjectInspectorOpen({
    executions,
    subjectView,
    understandingOpen,
    collaborationVisible,
  });
  const inspectorSelections = useSubjectInspectorMemory();
  useSubjectInspectorCommit(inspectorSelections, {
    contextKey,
    executions,
    understandingOpen,
    collaborationVisible,
  });
  const resizeInspector = (inspectorWidth: number) =>
    prefer({ inspectorWidth });
  const closeInspector = createSubjectInspectorCloseCommand({
    inspection: subjectInspection,
    collaboration: subjectCollaboration,
    prefer,
    onClosedFocus: () => {
      requestAnimationFrame(() => {
        const active = document.activeElement;
        if (
          active &&
          active !== document.body &&
          (input.current?.contains(active) ||
            active.closest?.(
              ".exchange-surface, .composer, .composer-question, dialog[open]",
            ))
        )
          return;
        const trigger =
          document.querySelector<HTMLElement>(".inspector-toggle");
        if (trigger?.getClientRects().length) trigger.focus();
        else (input.current ?? toggle.current)?.focus();
      });
    },
  });
  const { surfaceDraft, draft } = readWorkSurfaceDraft(
    workSurface,
    drafts,
    emptyDraft,
  );
  const composerPreferences = useComposerPreferences(client.boot ?? undefined, client.online);
  const canChooseRequestApproval = client.boot?.capabilities.requestApprovalSettings === true;
  const selectionScope = JSON.stringify([client.boot?.csrfToken, contextKey]);
  const [requestExecution, setRequestExecution] = useState<{
    key: string;
    snapshot: SessionPermissionsSnapshot | null;
  }>();
  const onExecutionSelection = useCallback((snapshot: SessionPermissionsSnapshot | null) => {
    setRequestExecution({ key: selectionScope, snapshot });
  }, [selectionScope]);
  const requestSettings = requestExecution?.key === selectionScope ? requestExecution.snapshot : null;
  const sessionEvaluation = useSessionEvaluation({
    enabled: !!client.boot?.capabilities.sessionEvaluationSettings &&
      !!conversationId && !!conversationProjectId && !selectedConversation?.archivedAt,
    online: client.online && !!client.boot?.runtime.connected,
    visible: inputVisible,
    identityGeneration: client.boot?.csrfToken ?? "",
    draftKey: conversationId,
    scope: selectedDraft ? undefined : { projectId: conversationProjectId, conversationId },
    // A device preference has no Session identity. Never copy it into an
    // existing conversation, even when its current policy is inheritance.
    seed: { model: draft.model ?? null, reasoningEffort: draft.reasoningEffort ?? null },
    onLocalDraft: ({ model, reasoningEffort }) =>
      updateDraft(contextKey, (current) => ({
        ...current,
        model: model ?? undefined,
        reasoningEffort: reasoningEffort ?? undefined,
      }), surfaceDraft),
  });
  const requestEvaluation = sessionEvaluation.enabled
    ? draft.requestEvaluation
    : undefined;
  const inference = sessionEvaluation.enabled
    ? requestEvaluation ?? sessionEvaluation.defaults
    : composerPreferences.values.inference;
  const modelPreference = inference ? inference.model ?? undefined : draft.model;
  const sessionModel = sessionEvaluation.enabled ? sessionEvaluation.defaults.model : null;
  const chosenModel = modelPreference ?? sessionModel ?? client.boot?.runtime.model ?? undefined;
  const chosenReasoning = inference ? inference.reasoningEffort ?? undefined : draft.reasoningEffort;
  const reasoningScopeKey = JSON.stringify([
    client.boot?.csrfToken ?? "",
    modelPreference ?? "",
    chosenReasoning ?? "",
  ]);
  const [resolvedInferenceReasoning, setResolvedInferenceReasoning] = useState<{
    key: string;
    effort: ReasoningEffort | undefined;
  }>();
  const handleResolvedReasoningChange = useCallback(
    (effort: ReasoningEffort | undefined) => {
      setResolvedInferenceReasoning((prev) =>
        prev?.key === reasoningScopeKey && prev.effort === effort
          ? prev
          : { key: reasoningScopeKey, effort },
      );
    },
    [reasoningScopeKey],
  );
  const cachedCatalog = modelCatalogCache.get(
    `${applicationIdentity()}:models`,
  ) as ModelCatalog | undefined;
  const cachedCatalogHasConfiguredModel = Boolean(
    modelPreference?.trim() ||
      (cachedCatalog?.current?.trim() &&
        cachedCatalog.options.some(
          (option) => option.id === cachedCatalog.current.trim(),
        )),
  );
  const cachedResolvedReasoning =
    cachedCatalog?.reasoning && cachedCatalogHasConfiguredModel
      ? resolveReasoningEffort(
          reasoningLevels(cachedCatalog, modelPreference ?? ""),
          chosenReasoning ?? cachedCatalog.reasoning.current,
        )
      : undefined;
  const effectiveReasoning =
    sessionEvaluation.enabled
      ? chosenReasoning
      : resolvedInferenceReasoning?.key === reasoningScopeKey
      ? resolvedInferenceReasoning.effort
      : cachedResolvedReasoning ?? chosenReasoning;
  const editInference = (model: string | null, reasoningEffort: ReasoningEffort | null) => {
    const next = { model, reasoningEffort };
    if (!sessionEvaluation.enabled) composerPreferences.edit("inference", next);
    else if (requestEvaluation) {
      updateDraft(contextKey, (current) => ({ ...current, requestEvaluation: next }), surfaceDraft);
    } else sessionEvaluation.edit(next);
  };
  const commentDiscussions = useCommentDiscussions({
    projectId: conversationProjectId,
    conversationId,
    identity: client.boot!.csrfToken,
    storageScope: `${client.boot!.centerId}:${client.boot!.principalId}`,
    connected: client.online && client.boot!.runtime.connected,
    enabled:
      !!client.boot!.capabilities.commentDiscussions &&
      !selectedDraft &&
      !selectedConversation?.archivedAt,
    model: chosenModel,
    reasoningEffort: effectiveReasoning ?? (requestEvaluation && sessionEvaluation.defaults.reasoningEffort) ?? undefined,
  });
  useLayoutEffect(() => {
    commentDiscussionsRef.current = {
      enabled: commentDiscussions.enabled,
      controller: commentDiscussions.controller,
      unread: commentDiscussions.unread,
      open: commentDiscussions.open,
      openItem: commentDiscussions.openItem,
      projectId: conversationProjectId,
      conversationId,
    };
  });
  useLayoutEffect(
    () => () => {
      commentDiscussionsRef.current = null;
    },
    [],
  );
  const mac = /Mac|iPhone|iPad/.test(navigator.platform),
    shortcut = mac ? "⌘J" : "Ctrl+J";
  function prefer(change: Partial<Preferences>) {
    if (!origin.isActive()) return;
    if (isNavigationPreferenceChange(change)) {
      navigation.beginIntent();
      setUnderstandingOpen(false);
      navigation.resetPreferenceNavigation();
      clearResizePreview();
    }
    writePreferences(
      (previous) => mergeNavigationPreferences(previous, change),
      "settings",
    );
  }
  function writePreferences(
    update: Parameters<PreferenceWriter<Preferences>>[0],
    failure: Parameters<PreferenceWriter<Preferences>>[1],
  ) {
    if (!origin.isActive()) return;
    host.writePreferences(update, failure, origin.capturePrivateCommit());
  }
  function continueNavigation(
    change: Partial<Preferences>,
    intent: NavigationIntent,
    destination: CurrentDestination,
  ) {
    const current = host.currentProjection();
    if (
      !navigation.isCurrent(intent.generation) ||
      !current ||
      !destination(current)
    )
      return;
    if (isNavigationPreferenceChange(change)) {
      intent.generation = navigation.beginIntent();
      // Old private setters/DOM refs are never rebound to the new private tree.
      if (origin.isActive()) {
        setUnderstandingOpen(false);
        navigation.resetPreferenceNavigation();
        clearResizePreview();
      } else navigation.resetPreferenceNavigation();
    }
    host.writePreferences(
      (previous) => mergeNavigationPreferences(previous, change),
      "settings",
      destination,
    );
  }
  function setDraft(key: string, value: InputDraft) {
    if (!origin.isActive()) return;
    if (key === currentContext.current && value.body !== drafts[key]?.body)
      dictationControls.current?.interrupt();
    writeDrafts((previous) =>
      replaceComposerSurface(previous, key, emptyDraft, value),
    );
  }
  function updateDraft(
    key: string,
    update: (value: InputDraft) => InputDraft,
    initial: InputDraft = emptyDraft,
  ) {
    if (!origin.isActive()) return;
    writeDrafts((previous) =>
      updateComposerDraft(previous, key, emptyDraft, update, initial),
    );
  }
  function removeComposerReference(
    kind: "intent" | "scriptGeneration" | "association",
  ) {
    if (
      !origin.isActive() ||
      currentContext.current !== contextKey ||
      cognitiveChoiceOwner.current.scopeKey !== cognitiveChoiceScopeKey ||
      sending ||
      draft.pendingSupplement
    )
      return;
    updateDraft(contextKey, (current) => {
      // Remove only the reference the person actually saw. Preserve newer
      // text, attachments, quotes and choices, never spread a rendered draft.
      if (kind === "association") {
        if (
          current.cognitiveApplication !== draft.cognitiveApplication ||
          current.cognitiveObject !== draft.cognitiveObject ||
          current.selection !== draft.selection ||
          current.revision !== draft.revision ||
          current.reading !== draft.reading
        )
          return current;
        return detachComposerAssociation(current);
      }
      if (current[kind] !== draft[kind]) return current;
      if (kind === "scriptGeneration") {
        const { scriptGeneration: _, ...rest } = current;
        return rest;
      }
      if (current.taskResult !== draft.taskResult) return current;
      const { taskResult: _, intent: __, ...rest } = current;
      return rest;
    });
    input.current?.focus({ preventScroll: true });
  }
  function requestCognitiveApplicationChoice(
    entry?: CognitiveApplicationEntry,
    expectedScopeKey = cognitiveChoiceScopeKey,
  ) {
    if (
      !currentCognitiveChoiceWindow() ||
      !origin.isActive() ||
      !host.currentProjection() ||
      expectedScopeKey !== cognitiveChoiceOwner.current.scopeKey ||
      currentContext.current !== contextKey
    ) {
      setNotice(t("shell.notice.inputScopeChanged"));
      return;
    }
    setCognitiveChoice({
      scopeKey: expectedScopeKey,
      contextKey,
      ...(entry ? { entryKey: entry.key } : {}),
    });
  }
  function chooseInputApplication(
    target: CognitiveAppApplicationTarget | null,
    expectedScopeKey: string,
    expectedContextKey: string,
    creation?: CognitiveCreationChoice,
  ) {
    let selected: CognitiveAppApplicationTarget | null;
    try {
      selected =
        target === null ? null : parseCognitiveAppApplicationTarget(target);
    } catch {
      setNotice(t("shell.notice.invalidAppTarget"));
      return;
    }
    const current = cognitiveChoiceOwner.current;
    if (
      !currentCognitiveChoiceWindow() ||
      !origin.isActive() ||
      !host.currentProjection() ||
      current.scopeKey !== expectedScopeKey ||
      currentContext.current !== expectedContextKey
    ) {
      setNotice(t("shell.notice.inputScopeChanged"));
      return;
    }
    let creationPrepared = false;
    const write = () =>
      writeDrafts((previous) => {
        const live = cognitiveChoiceOwner.current;
        if (
          !currentCognitiveChoiceWindow() ||
          !origin.isActive() ||
          !host.currentProjection() ||
          live.scopeKey !== expectedScopeKey ||
          currentContext.current !== expectedContextKey ||
          !live.project
        )
          return previous;
        const liveCreation = creation
          ? cognitiveCreationChoices(live.directory).find(
              (candidate) =>
                candidate.key === creation.key &&
                sameCognitiveAppApplicationTarget(
                  candidate.target,
                  selected ?? undefined,
                ) &&
                candidate.intent.operationId === creation.intent.operationId &&
                candidate.intent.label === creation.intent.label &&
                candidate.intent.prompt === creation.intent.prompt,
            )
          : undefined;
        if (creation && (live.creationBusy || !liveCreation)) {
          setNotice(t("shell.notice.createOrScopeUnavailable"));
          return previous;
        }
        if (
          selected &&
          !live.directory.quickEntries.some(
            (entry) =>
              entry.kind === "cognitive" &&
              cognitiveApplicationTargets(entry).some((candidate) =>
                sameCognitiveAppApplicationTarget(candidate, selected),
              ),
          )
        ) {
          setNotice(t("shell.notice.appOrConnectionUnavailable"));
          return previous;
        }
        // Prepare the same latest surface/quote carrier as the original composer
        // helper, but reject before invoking it. Its accepted legacy behavior
        // creates the quote bucket even when a surface callback is a no-op.
        const quotesKey = expectedContextKey.split(":")[0] + ":quotes";
        const latest = {
          ...(previous[expectedContextKey] ?? emptyDraft),
          textQuotes: previous[quotesKey]?.textQuotes ?? [],
        };
        const scope = {
          projectId: live.project.id,
          expectedContextKey,
          currentContextKey: currentContext.current,
          artifactId: live.artifact?.id ?? null,
          cognitiveSurface: live.cognitiveSurface ?? null,
        };
        const result = liveCreation
          ? prepareCognitiveCreation(latest, liveCreation, scope)
          : chooseCognitiveApplication(latest, selected, scope);
        if (!result.ok) {
          setNotice(result.error);
          return previous;
        }
        creationPrepared = !!liveCreation;
        return updateComposerDraft(
          previous,
          expectedContextKey,
          emptyDraft,
          () =>
            selected
              ? { ...result.draft, detachedAssociation: false }
              : result.draft,
        );
      });
    if (creation) flushSync(write);
    else write();
    if (
      creationPrepared &&
      origin.isActive() &&
      cognitiveChoiceOwner.current.scopeKey === expectedScopeKey &&
      currentContext.current === expectedContextKey
    ) {
      showInput();
      input.current?.focus({ preventScroll: true });
    }
    setCognitiveChoice(null);
  }
  function prepareBuiltinInput(
    intent: InputIntent,
    expectedScopeKey: string,
    expectedContextKey: string,
  ) {
    let prepared = false;
    flushSync(() =>
      writeDrafts((previous) => {
        const live = cognitiveChoiceOwner.current;
        if (
          !currentCognitiveChoiceWindow() ||
          !origin.isActive() ||
          !host.currentProjection() ||
          live.scopeKey !== expectedScopeKey ||
          currentContext.current !== expectedContextKey ||
          live.creationBusy ||
          !live.project ||
          live.cognitiveSurface
        ) {
          setNotice(t("shell.notice.inputScopeUnavailable"));
          return previous;
        }
        const result = prepareBuiltinCreation(
          previous[expectedContextKey] ?? emptyDraft,
          intent,
        );
        if (!result.ok) {
          setNotice(result.error);
          return previous;
        }
        prepared = true;
        return updateComposerDraft(
          previous,
          expectedContextKey,
          emptyDraft,
          () => result.draft,
        );
      }),
    );
    if (
      prepared &&
      origin.isActive() &&
      cognitiveChoiceOwner.current.scopeKey === expectedScopeKey &&
      currentContext.current === expectedContextKey
    ) {
      showInput();
      input.current?.focus({ preventScroll: true });
    }
  }
  /** Choosing a new input target uses this same persisted draft owner. Only
   * these new mutations fail closed; existing no-target input behavior stays
   * with its original owner and lenient presentation preferences. */
  function currentCognitiveChoiceWindow() {
    try {
      return requirePersistentDraftOwner() === draftOwner;
    } catch {
      return false;
    }
  }
  function requestCognitiveGui(
    entry: CognitiveApplicationEntry,
    scopeKey: string,
  ) {
    const current = cognitiveChoiceOwner.current;
    if (
      !currentCognitiveChoiceWindow() ||
      !origin.isActive() ||
      !host.currentProjection() ||
      current.scopeKey !== scopeKey ||
      !current.directory.entries.some(
        (candidate) =>
          candidate.kind === "cognitive" &&
          candidate.key === entry.key &&
          candidate.gui === "available" &&
          candidate.inputAvailability === "selectable",
      )
    )
      return;
    if (
      entry.metadata.runtimeMode === "sandbox-only" ||
      entry.metadata.runtimeMode === "local-ipc" ||
      (entry.connections.length === 1 &&
        entry.connections[0]?.serviceId === "morphz-sandbox")
    ) {
      const targets = cognitiveApplicationTargets(entry);
      if (targets.length === 1) {
        // A cached view must not bypass the explicit connection picker.
        const warmIdx = scopedWarmSlots.findIndex(
          (slot) => slot?.entryKey === entry.key,
        );
        const source = warmIdx >= 0 ? warmViews[warmIdx]!.value : null;
        if (
          source &&
          currentCognitiveViewSource(source) &&
          source.binding.connectionId === targets[0]!.connectionId &&
          activateRunningCognitiveView(entry)
        )
          return;
        void openCognitiveGui(targets[0]!, scopeKey);
        return;
      }
    }
    setCognitiveGuiChoice({ scopeKey, entryKey: entry.key });
  }
  async function openCognitiveGui(
    target: CognitiveAppApplicationTarget,
    scopeKey: string,
  ) {
    const currentChoice = cognitiveChoiceOwner.current;
    const entry = currentChoice.directory.entries.find(
      (entry) =>
        entry.kind === "cognitive" &&
        entry.gui === "available" &&
        cognitiveApplicationTargets(entry).some((candidate) =>
          sameCognitiveAppApplicationTarget(candidate, target),
        ),
    );
    const connection =
      entry?.kind === "cognitive"
        ? entry.connections.find(
            (connection) => connection.connectionId === target.connectionId,
          )
        : null;
    if (
      !currentCognitiveChoiceWindow() ||
      currentChoice.scopeKey !== scopeKey ||
      !currentChoice.project ||
      entry?.kind !== "cognitive" ||
      !entry.metadata.grant ||
      !connection ||
      !origin.isActive()
    )
      return;
    const projectId = currentChoice.project.id;
    const grantRevision = entry.metadata.grant.revision;
    const connectionRevision = connection.revision;
    const key = currentChoice.contextKey;
    const identityGeneration = cognitiveIdentityGeneration;
    setCognitiveGuiChoice(null);
    cognitiveOpen.current?.abort.abort();
    const pending: NonNullable<typeof cognitiveOpen.current> = {
      generation: navigation.beginOpen(),
      abort: new AbortController(),
      active: true,
    };
    cognitiveOpen.current = pending;
    const privateCommit = origin.capturePrivateCommit();
    const intent = { generation: pending.generation };
    const destination: CurrentDestination = (current) =>
      privateCommit(current) &&
      navigation.isCurrent(intent.generation) &&
      current.workspace.projects.some(
        (p) => p.id === projectId && projectStatus(p) === "active",
      );
    const current = () => {
      const projection = host.currentProjection();
      const choice = cognitiveChoiceOwner.current;
      const candidate = choice.directory.entries.find(
        (candidate) =>
          candidate.kind === "cognitive" && candidate.key === entry.key,
      );
      return (
        pending.active &&
        !pending.abort.signal.aborted &&
        !!projection &&
        destination(projection) &&
        currentCognitiveChoiceWindow() &&
        choice.scopeKey === scopeKey &&
        choice.contextKey === key &&
        candidate?.kind === "cognitive" &&
        candidate.metadata.grant?.revision === grantRevision &&
        candidate.connections.some(
          (connection) =>
            connection.connectionId === target.connectionId &&
            connection.revision === connectionRevision,
        ) &&
        cognitiveApplicationTargets(candidate).some((candidate) =>
          sameCognitiveAppApplicationTarget(candidate, target),
        )
      );
    };
    const timer = setTimeout(() => pending.abort.abort(), 30_000);
    try {
      const opened = await createCognitiveViewOpening({
        current,
        call: (method, parameters, options) =>
          applicationCall(method, parameters, {
            ...options,
            identityGeneration,
          }),
      }).open(
        {
          projectId,
          target,
          expectedGrantRevision: grantRevision,
          expectedConnectionRevision: connectionRevision,
          commandId: crypto.randomUUID(),
        },
        pending.abort.signal,
      );
      if (!current()) return;
      // Restoring this committed position reads through the original view owner;
      // a launch receipt or an opening-source prop never becomes a permission.
      let committing = true;
      const commit: CurrentDestination = (current) =>
        committing && destination(current);
      try {
        const targetSpace = state?.projects.find((p) => p.id === projectId);
        const isProjectSpace =
          !!targetSpace && spaceKind(targetSpace) === "project";
        flushSync(() => {
          recordRunningCognitiveView(opened.location.slot, {
            enteredFromDeskLauncher:
              prefs.view === "desk" && !activeInstance && !cognitiveRequested,
          });
          setCreating(null);
          setExecutions(null);
          setWebsiteIntent(null);
          continueNavigation(
            {
              view: isProjectSpace ? "projects" : "desk",
              ...(isProjectSpace
                ? { projectId, projectOpen: true }
                : { projectOpen: false }),
              artifactId: null,
              cognitiveLocation: opened.location,
            },
            intent,
            commit,
          );
          pending.generation = intent.generation;
          if (cognitiveLocationKey === JSON.stringify(opened.location))
            cognitiveView.reload();
        });
      } finally {
        committing = false;
      }
    } catch (error) {
      const projection = host.currentProjection();
      if (projection && destination(projection) && origin.isActive())
        setNotice(
          error instanceof Error
            ? error.message
            : t("shell.notice.appViewOpenFailed"),
        );
    } finally {
      pending.active = false;
      clearTimeout(timer);
      pending.abort.abort();
      if (cognitiveOpen.current === pending) cognitiveOpen.current = null;
      navigation.finishOpen(intent.generation);
    }
  }
  function currentCognitiveViewSource(source: CognitiveAppViewUi) {
    const directory = cognitiveChoiceOwner.current.directory;
    const entry = directory.entries.find(
      (entry) =>
        entry.kind === "cognitive" &&
        entry.metadata.appId === source.authority.appId &&
        entry.metadata.version === source.authority.version &&
        entry.metadata.definitionHash === source.authority.definitionHash,
    );
    return (
      entry?.kind === "cognitive" &&
      entry.inputAvailability === "selectable" &&
      entry.metadata.grant?.revision === source.grantRevision &&
      entry.connections.some(
        (connection) =>
          connection.state === "active" &&
          connection.connectionId === source.binding.connectionId &&
          connection.revision === source.connectionRevision &&
          connection.instanceId === source.authority.instanceId &&
          connection.serviceId === source.authority.serviceId &&
          connection.dataAuthorityId === source.authority.dataAuthorityId,
      )
    );
  }
  function captureCognitiveInputSource(source: CognitiveAppViewUi) {
    const published = cognitivePublication.current;
    const viewLease = published?.view.captureLease(source);
    if (
      !published ||
      !viewLease ||
      !currentCognitiveChoiceWindow() ||
      !currentCognitiveViewSource(source) ||
      cognitiveOpen.current
    )
      return null;
    const key = published.contextKey;
    const initialSource = published.source;
    const privateCommit = origin.capturePrivateCommit();
    const current = () => {
      const current = host.currentProjection();
      return (
        !!current &&
        privateCommit(current) &&
        viewLease.isCurrent() &&
        currentCognitiveChoiceWindow() &&
        currentCognitiveViewSource(source) &&
        !cognitiveOpen.current &&
        currentContext.current === key &&
        cognitivePublication.current?.source === initialSource &&
        cognitivePublication.current.contextKey === key
      );
    };
    if (!current()) return null;
    return { published, viewLease, key, current };
  }
  async function prepareCognitiveInput(
    request: Parameters<CognitiveBrowserRouterPorts["compose"]>[0],
    signal: AbortSignal,
  ) {
    const identityGeneration = cognitiveIdentityGeneration;
    const objectOwner = createCognitiveObjectOwner({
      call: (method, parameters, options) =>
        applicationCall(method, parameters, {
          ...options,
          identityGeneration,
        }),
    });
    return createCognitiveComposePreparation({
      captureScope(source) {
        const lease = captureCognitiveInputSource(source);
        return lease
          ? {
              scope: {
                key: lease.key,
                surface: lease.viewLease.surface,
                viewRevision: source.view.revision,
                bindingRevision: source.binding.revision,
              },
              isCurrent: lease.current,
            }
          : null;
      },
      locatorForView: objectOwner.locatorForView,
      writeInputs: draftCommands.writeInputs,
      flushSync,
      publishedDraft: (key) => cognitivePublication.current?.drafts[key],
      emptyDraft,
      onPrepared(bodyChanged) {
        if (bodyChanged) dictationControls.current?.interrupt();
        showInput();
      },
    })(request, signal);
  }
  async function openCognitiveDocumentObject(
    request: Parameters<CognitiveBrowserRouterPorts["openObject"]>[0],
    signal: AbortSignal,
  ) {
    const published = cognitivePublication.current;
    const lease = published?.view.captureLease(request.source);
    if (
      !published ||
      !lease ||
      !currentCognitiveViewSource(request.source) ||
      signal.aborted
    )
      throw { code: "unavailable" };
    const initialSource = published.source;
    const privateCommit = origin.capturePrivateCommit();
    const current = () => {
      const current = host.currentProjection();
      return (
        !!current &&
        privateCommit(current) &&
        lease.isCurrent() &&
        currentCognitiveViewSource(request.source) &&
        cognitivePublication.current?.source === initialSource
      );
    };
    const identityGeneration = cognitiveIdentityGeneration;
    const objectOwner = createCognitiveObjectOwner({
      call: (method, parameters, options) =>
        applicationCall(method, parameters, {
          ...options,
          identityGeneration,
        }),
    });
    if (!current()) throw { code: "unavailable" };
    const locator = await objectOwner.locatorForView(
      request.source,
      request.object,
      signal,
    );
    if (signal.aborted || !current()) throw { code: "unavailable" };
    if (!(await openCognitiveOriginal(locator, { signal, current })))
      throw { code: "unavailable" };
    // Internal real publication fact. A terminal navigation normally destroys
    // this source; the accepted router/consumer post-gates then suppress ACK.
    return { opened: true as const, object: request.object };
  }
  function open(id: string, revision?: number, page?: number) {
    if (!origin.isActive()) return;
    setWebsiteIntent(null);
    void openUser(id, revision, page);
  }
  async function openCognitiveOriginal(
    raw: CognitiveAppObjectLocator,
    options?: { signal: AbortSignal; current(): boolean },
  ): Promise<boolean> {
    if (
      !origin.isActive() ||
      options?.signal.aborted ||
      options?.current() === false
    )
      return false;
    let locator: CognitiveAppObjectLocator;
    try {
      locator = parseCognitiveAppObjectLocator(raw);
    } catch {
      setNotice(t("shell.notice.invalidOriginalRef"));
      return false;
    }
    cognitiveOpen.current?.abort.abort();
    const generation = navigation.beginOpen();
    const pending: NonNullable<typeof cognitiveOpen.current> = {
      generation,
      abort: new AbortController(),
      active: true,
    };
    cognitiveOpen.current = pending;
    const privateCommit = origin.capturePrivateCommit();
    const intent = { generation };
    const destination: CurrentDestination = (current) =>
      (pending.active || pending.publication?.committed === true) &&
      privateCommit(current) &&
      navigation.isCurrent(intent.generation) &&
      current.workspace.projects.some((p) => p.id === locator.projectId);
    const deadline = setTimeout(() => pending.abort.abort(), 30_000);
    // A source Document may disappear during the synchronous destination
    // commit. Before that attempt it cancels the acquired read; after it begins
    // only the destination's original private owner decides publication. The
    // consumer's post-gate still suppresses replies to a retired source.
    const cancel = () => {
      if (!pending.publication) pending.abort.abort();
    };
    options?.signal.addEventListener("abort", cancel, { once: true });
    try {
      const value = await cognitive.readOriginal(locator, pending.abort.signal);
      const current = host.currentProjection();
      if (
        pending.abort.signal.aborted ||
        options?.current() === false ||
        !current ||
        !destination(current)
      )
        return false;
      const targetConversation = conversationKey(locator.projectId);
      const targetExchangeKey =
        targetConversation === defaultConversation
          ? locator.projectId
          : targetConversation;
      const location = { kind: "original" as const, locator: value.locator };
      // One synchronous original-owner commit. The destination is sealed when
      // this publication attempt ends, so a deferred updater cannot navigate
      // after a refusal. Successful navigation may retire its source Document;
      // that retirement must not roll back the newly published original.
      const targetSpace = state?.projects.find(
        (p) => p.id === locator.projectId,
      );
      const isProjectSpace =
        !!targetSpace && spaceKind(targetSpace) === "project";
      flushSync(() => {
        setCreating(null);
        setExecutions(null);
        setWebsiteIntent(null);
        continueNavigation(
          {
            view: isProjectSpace ? "projects" : "desk",
            ...(isProjectSpace
              ? { projectId: locator.projectId, projectOpen: true }
              : { projectOpen: false }),
            artifactId: null,
            artifactRevision: null,
            cognitiveLocation: location,
            ...(prefs.interactions?.[targetExchangeKey] === "history"
              ? { interactions: { [targetExchangeKey]: "recent" as const } }
              : {}),
          },
          intent,
          destination,
        );
        // continueNavigation owns its own new intent. Do not mistake this
        // successful transition for an external navigation that cancels us.
        pending.generation = intent.generation;
        const epoch =
          cognitiveReadNavigation.current.key === JSON.stringify(location)
            ? cognitiveReadNavigation.current.epoch
            : intent.generation;
        pending.publication = { value, location, epoch, committed: false };
        cognitive.adopt(value, epoch);
      });
      pending.active = false;
      const published = pending.publication?.committed === true;
      const committedProjection = host.currentProjection();
      if (
        !published ||
        !committedProjection ||
        !destination(committedProjection)
      )
        return false;
      host.recordContentVisit(value.entry.id, destination);
      return true;
    } catch (error) {
      if (
        !pending.publication?.committed &&
        navigation.isCurrent(intent.generation) &&
        origin.isActive()
      )
        setNotice(
          pending.abort.signal.aborted
            ? t("shell.notice.originalReadAborted")
            : error instanceof Error
              ? error.message
              : t("shell.notice.originalReadFailed"),
        );
      return pending.publication?.committed === true;
    } finally {
      pending.active = false;
      clearTimeout(deadline);
      options?.signal.removeEventListener("abort", cancel);
      pending.abort.abort();
      if (cognitiveOpen.current === pending) cognitiveOpen.current = null;
      navigation.finishOpen(intent.generation);
    }
  }
  const {
    selectContentScope,
    selectConversation,
    createProjectConversation,
    discardConversationDraft,
    restoreConversationDraft,
    openProject,
    prepareCreatedProject,
  } = createPrivateProjectConversationScope({
    render: {
      state,
      prefs,
      navigationProject,
      project,
      sharedDefault,
      defaultConversation,
      conversationId,
      hasConversationDraft,
      personalSpace,
    },
    origin,
    draftCommands,
    sendPending,
    navigation: {
      navigationGeneration,
      isCurrent: navigation.isCurrent,
      setWebsiteIntent,
      prefer,
      continueNavigation,
    },
    host,
    privateUi: { setContentScope, setCreating, setExecutions },
    exchange: { keepExchangeOpen, requestConversationFocus },
    onNotice: setNotice,
  });
  const {
    openTextQuote,
    composeContent,
    composeReading,
    composeIntent,
    prepareSearchQuote,
    selectArtifactQuote,
    changeTextQuotes,
    focusCommentComposer,
  } = createExchangeReferenceCommands({
    render: {
      conversationId,
      contextKey,
      workspace: state,
      drafts,
      draft,
      sending,
      emptyDraft,
    },
    scope: { conversationKey },
    origin,
    navigation: {
      navigationGeneration,
      isCurrent: navigation.isCurrent,
      setExplicitWebsiteIntent: setWebsiteIntent,
      openObject,
      openScriptLocation,
      openBrowser,
      openLocalDocument: openLocalDocumentById,
      openCognitiveObject: async (source) => {
        if (
          cognitiveView.value?.binding.appId === source.appId &&
          cognitiveInspectorActionRef.current
        ) {
          const loc =
            source.locator && typeof source.locator === "object"
              ? (source.locator as Record<string, unknown>)
              : {};
          const sectionId =
            typeof loc.sectionId === "string" ? loc.sectionId : "";
          const start =
            typeof loc.start === "number" && Number.isFinite(loc.start)
              ? Math.max(0, Math.floor(loc.start))
              : 0;
          cognitiveInspectorActionRef.current(
            `discussion:jump:${source.objectId}:${sectionId}:${start}`.slice(
              0,
              200,
            ),
          );
          return;
        }
        const entry = cognitiveApplications.find(
          (item) => item.metadata.appId === source.appId,
        );
        if (entry) {
          await launchDockApplication({
            id: entry.metadata.appId,
            version: entry.metadata.version,
          });
          return;
        }
        setNotice(t("conversation.reference.keptWithoutPosition"));
      },
      activateApplication,
      selectConversation,
    },
    client,
    drafts: { replace: setDraft, update: updateDraft },
    exchange: {
      keepOpen: keepExchangeOpen,
      showInput,
      setInteraction,
      requestConversationFocus,
      scheduleSearchQuoteFocus: (id, generation) => {
        if (!exchange.current?.contains(document.activeElement))
          requestConversationFocus(id, generation);
      },
      scheduleCommentComposerFocus: () =>
        requestAnimationFrame(() =>
          input.current?.focus({ preventScroll: true }),
        ),
    },
    quotes: {
      clearSelection: () => window.getSelection()?.removeAllRanges(),
      reveal: (quote) => {
        const revealed = revealTextQuote(quote);
        if (revealed && quote.discussionReply) {
          if (!dialogueCanvas && conversationVisible) setInteraction("input");
          commentDiscussions.openReply(quote);
        }
        return revealed;
      },
      setReveal: (value) => {
        setQuoteReveal(value);
        if (value.quote.discussionReply) {
          if (
            value.quote.source.kind !== "message" &&
            !dialogueCanvas &&
            conversationVisible
          )
            setInteraction("input");
          commentDiscussions.openReply(value.quote);
        }
      },
    },
    onNotice: setNotice,
  });
  function readingTargetConsumed(requestId: string) {
    if (prefs.readingTarget?.requestId === requestId)
      prefer({ readingTarget: null });
  }
  function writingTargetConsumed(requestId: string) {
    setWritingTarget((current) =>
      current?.requestId === requestId ? null : current,
    );
  }
  async function openWritingDocument(contentId: string) {
    setWritingTarget({
      artifactId: contentId,
      requestId: crypto.randomUUID(),
    });
    await launchDockApplication({
      id: writingApplication.id,
      version: writingApplication.version,
    });
  }
  async function openScript(output: ScriptOutput) {
    return openScriptLocation(scriptOutputLocation(output));
  }
  const closeSpeech = createExchangeInputToolCloseCommand({
    dictation: inputDictation,
    media: inputMedia,
    currentContext,
    keepExchangeOpen,
    focusMicrophone: () =>
      exchange.current
        ?.querySelector<HTMLButtonElement>(
          `button[aria-label="${t("shell.composer.voiceInput")}"]`,
        )
        ?.focus(),
  });
  useEffect(() => {
    function keyboard(e: KeyboardEvent) {
      if (e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
      // Native dialogs own Escape/focus while modal. Global composer shortcuts
      // must not consume their cancel event or open a second modal behind them.
      if (document.querySelector("dialog[open]")) return;
      if (e.key === "Escape" && speech && !speech.modal) {
        e.preventDefault();
        closeSpeech();
        return;
      }
      if (
        hasPrimaryShortcutModifier(e) &&
        !e.altKey &&
        !e.shiftKey &&
        e.key.toLowerCase() === "k"
      ) {
        e.preventDefault();
        setSearchOpen((previous) => !previous);
        return;
      }
      if (
        hasPrimaryShortcutModifier(e) &&
        !e.altKey &&
        !e.shiftKey &&
        e.key === ","
      ) {
        e.preventDefault();
        setSettingsSection((current) => {
          if (current) return current;
          const active = document.activeElement;
          if (
            active instanceof HTMLElement &&
            active !== document.body &&
            active !== document.documentElement
          ) {
            settingsOriginRef.current = active;
          }
          return "general";
        });
        return;
      }
      if (
        hasPrimaryShortcutModifier(e) &&
        !e.altKey &&
        !e.shiftKey &&
        e.key.toLowerCase() === "b"
      ) {
        const target = e.target;
        if (
          target instanceof HTMLInputElement ||
          target instanceof HTMLTextAreaElement ||
          target instanceof HTMLSelectElement ||
          (target instanceof HTMLElement && target.isContentEditable)
        )
          return;
        e.preventDefault();
        prefer({ sidebar: !prefs.sidebar });
        return;
      }
      if (
        hasPrimaryShortcutModifier(e) &&
        !e.altKey &&
        !e.shiftKey &&
        e.key.toLowerCase() === "j"
      ) {
        if (creating) return;
        e.preventDefault();
        if (!e.repeat) {
          if (inputVisible && !dialogueCanvas) hideInput();
          else showInput();
        }
      } else if (e.key === "Escape") {
        if (creating) return;
        if (mobileNavOpen) {
          e.preventDefault();
          setMobileNavOpen(false);
          return;
        }
        if (
          inspectorOpen &&
          (rightInspector.mode === "overlay" ||
            !input.current?.contains(document.activeElement))
        ) {
          e.preventDefault();
          closeInspector();
        } else if (
          inputVisible &&
          input.current?.contains(document.activeElement)
        ) {
          e.preventDefault();
          hideInput();
        }
      }
    }
    window.addEventListener("keydown", keyboard);
    return () => window.removeEventListener("keydown", keyboard);
  }, [
    interaction,
    dialogueCanvas,
    contextKey,
    creating,
    mobileNavOpen,
    mobileCollaboration,
    executions,
    understandingOpen,
    collaborationVisible,
    inspectorOpen,
    rightInspector.mode,
    subjectView,
    prefs.sidebar,
    speech,
    client.boot?.capabilities.modelSettings,
  ]);
  useDesktopAppearance(prefs.appearance);
  useEffect(() => {
    writeAppearanceHint(prefs.appearance);
    if (typeof window !== "undefined") {
      window.dispatchEvent(new Event("morphz:appearance-hint-changed"));
    }
  }, [prefs.appearance]);
  const [ambientEnv, setAmbientEnv] = useState(() => {
    const darkMq =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-color-scheme: dark)")?.matches;
    const motionMq =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
    const transparencyMq =
      typeof window !== "undefined" &&
      (window.matchMedia?.("(prefers-reduced-transparency: reduce)")
        ?.matches ||
        window.matchMedia?.("(prefers-contrast: more)")?.matches ||
        window.matchMedia?.("(forced-colors: active)")?.matches);
    const compactMq =
      typeof window !== "undefined" &&
      window.matchMedia?.("(max-width: 560px)")?.matches;
    const ds =
      typeof document !== "undefined" ? document.documentElement.dataset : {};
    return {
      systemDark: Boolean(darkMq),
      systemReducedMotion: Boolean(motionMq),
      transparencyBlocked: Boolean(
        transparencyMq ||
          ds.reducedTransparency === "true" ||
          ds.nativeContrast === "more",
      ),
      compactViewport: Boolean(compactMq),
    };
  });
  useEffect(() => {
    if (typeof window === "undefined") return;
    const darkMq = window.matchMedia?.("(prefers-color-scheme: dark)");
    const motionMq = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    const redTransMq = window.matchMedia?.(
      "(prefers-reduced-transparency: reduce)",
    );
    const contrastMq = window.matchMedia?.("(prefers-contrast: more)");
    const forcedMq = window.matchMedia?.("(forced-colors: active)");
    const compactMq = window.matchMedia?.("(max-width: 560px)");
    const sync = () => {
      const ds = document.documentElement.dataset;
      setAmbientEnv({
        systemDark: Boolean(darkMq?.matches),
        systemReducedMotion: Boolean(motionMq?.matches),
        transparencyBlocked: Boolean(
          redTransMq?.matches ||
            contrastMq?.matches ||
            forcedMq?.matches ||
            ds.reducedTransparency === "true" ||
            ds.nativeContrast === "more",
        ),
        compactViewport: Boolean(compactMq?.matches),
      });
    };
    sync();
    darkMq?.addEventListener("change", sync);
    motionMq?.addEventListener("change", sync);
    redTransMq?.addEventListener("change", sync);
    contrastMq?.addEventListener("change", sync);
    forcedMq?.addEventListener("change", sync);
    compactMq?.addEventListener("change", sync);
    const mo = new MutationObserver(sync);
    mo.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-reduced-transparency", "data-native-contrast"],
    });
    return () => {
      darkMq?.removeEventListener("change", sync);
      motionMq?.removeEventListener("change", sync);
      redTransMq?.removeEventListener("change", sync);
      contrastMq?.removeEventListener("change", sync);
      forcedMq?.removeEventListener("change", sync);
      compactMq?.removeEventListener("change", sync);
      mo.disconnect();
    };
  }, []);
  const splashActive = useStartupSplashActive();
  const effectiveSplashActive = splashActive || splashHolding;
  const effectiveDark =
    prefs.appearance === "dark" ||
    (prefs.appearance === "system" && ambientEnv.systemDark);
  const isBrowserWorkspace =
    applicationWorkspaceOpen &&
    activeInstance?.applicationId === browserApplication.id;
  const standaloneCognitiveAppOpen = Boolean(
    cognitiveView.requested &&
      !applicationWorkspaceOpen &&
      !cognitive.requested &&
      !artifact &&
      creating !== "document" &&
      !(prefs.view === "projects" && prefs.projectOpen),
  );
  const ambientBackdropMode =
    !ambientEnv.transparencyBlocked &&
    prefs.ambientBackdrop !== "solid"
      ? prefs.ambientBackdrop
      : undefined;
  const ambientBackdropTheme = ambientBackdropMode
    ? effectiveDark
      ? "dark"
      : "light"
    : undefined;
  const cognitivePresentationTheme = useMemo(
    () => ({
      appearance: prefs.appearance,
      accent: prefs.accent,
      resolvedScheme: effectiveDark ? ("dark" as const) : ("light" as const),
      ambientBackdrop: ambientBackdropMode ?? ("solid" as const),
      reducedTransparency: Boolean(
        typeof document !== "undefined" &&
          document.documentElement.dataset.reducedTransparency === "true",
      ),
      nativeContrast: Boolean(
        typeof document !== "undefined" &&
          document.documentElement.dataset.nativeContrast === "more",
      ),
      motion:
        typeof document !== "undefined" &&
        document.documentElement.dataset.appMotion === "reduce"
          ? ("reduced" as const)
          : ("full" as const),
    }),
    [prefs.appearance, prefs.accent, effectiveDark, ambientBackdropMode],
  );
  const ambientSoftware = useMemo(
    () => Boolean(ambientBackdropMode) && isSoftwareWebGLRenderer(),
    [ambientBackdropMode],
  );
  useLayoutEffect(() => {
    syncBrowserChromeTheme(
      resolveBrowserChromeColor({
        splashActive: effectiveSplashActive,
        welcomePending: previewWelcomeOpen,
        ambientBackdropMode,
        effectiveDark,
        compactViewport: ambientEnv.compactViewport,
      }),
      {
        keepSplashPaint: effectiveSplashActive || previewWelcomeOpen,
        colorScheme: resolveBrowserChromeScheme({
          splashActive: effectiveSplashActive,
          welcomePending: previewWelcomeOpen,
          effectiveDark,
        }),
      },
    );
  }, [
    effectiveSplashActive,
    previewWelcomeOpen,
    ambientBackdropMode,
    effectiveDark,
    ambientEnv.compactViewport,
  ]);
  useLayoutEffect(() => {
    document.documentElement.dataset.appMotion = prefs.motion;
    window.dispatchEvent(new Event("morphz:motion-preference-changed"));
    return () => {
      delete document.documentElement.dataset.appMotion;
    };
  }, [prefs.motion]);
  async function importImage(image: File | undefined) {
    if (!origin.isActive()) return;
    const expectedNavigation = navigationGeneration.current;
    if (!image || !project || importing) return;
    setImporting(true);
    try {
      const { assetId } = await client.upload(image);
      if (!origin.isActive()) return;
      const receipt = await client.execute({
        type: "create-artifact",
        projectId: project.id,
        title:
          image.name.replace(/\.[^.]+$/, "").slice(0, 180) ||
          t("shell.notice.importedImage"),
        content: { kind: "image", assetId, alt: "" },
      });
      if (!origin.isActive() || !navigation.isCurrent(expectedNavigation))
        return;
      await openObject(project.id, receipt.entityId);
    } catch (e) {
      setNotice(e instanceof Error ? e.message : t("shell.notice.importFailed"));
    } finally {
      setImporting(false);
      if (file.current) file.current.value = "";
    }
  }
  if (!state || !project)
    return (
      <div className="startup">
        <h1>Morphz</h1>
        <p>
          {client.error
            ? t("shell.startup.workspaceLoadError")
            : t("shell.startup.openingWorkspace")}
        </p>
        {client.error && (
          <>
            <Button variant="secondary" onClick={() => void client.refresh()}>
              <RefreshCw />
              {t("shell.startup.reconnect")}
            </Button>
          </>
        )}
      </div>
    );
  const inboxCount = client.taskCounts.reduce(
    (total, count) => total + (count.actionableOpen ?? count.mineOpen),
    0,
  );
  const annotations = objectAnnotationItems(artifact, annotationResult);
  const stagedDraftStorage = useStagedDraftStorage();
  const [stagedDraftVersion, setStagedDraftVersion] = useState(0);
  useEffect(() => {
    if (typeof window === "undefined") return;
    const bump = () => setStagedDraftVersion((v) => v + 1);
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key.includes("create-document:")) {
        bump();
      }
    };
    window.addEventListener(STAGED_DRAFT_CHANGED_EVENT, bump);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(STAGED_DRAFT_CHANGED_EVENT, bump);
      window.removeEventListener("storage", onStorage);
    };
  }, []);
  void stagedDraftVersion;
  const activeStagedDraftId = project ? stagedDraftStorageId(project.id) : "";
  const activeStagedDraft = project
    ? readStagedDocumentDraft(stagedDraftStorage, project.id)
    : null;
  const activeStagedTitle = activeStagedDraft?.title.trim() ?? "";
  const activeStagedMarkdown = activeStagedDraft?.markdown ?? "";
  const activeStagedSerialized = serializeStagedDraftMarkdown(
    activeStagedDraft?.title ?? "",
    activeStagedMarkdown,
  );
  const activeStagedFileName = stagedDraftFilename(
    activeStagedDraft?.title ?? "",
  );
  const stagedDraftLabel = activeStagedTitle
    ? t("shell.scope.draftPrefix", { title: activeStagedTitle })
    : t("shell.scope.draftNewDoc");
  const contextTitle =
    cognitive.value?.original.title ??
    cognitiveView.value?.manifest.title ??
    (creating === "document" &&
    !inputSurfaceDetached(draft) &&
    !draft.continuation &&
    !draft.taskResult &&
    !draft.annotation
      ? stagedDraftLabel
      : undefined) ??
    artifact?.title ??
    (activeInstance?.applicationId === collaboratorsApplication.id &&
    !inputSurfaceDetached(draft) &&
    selectedActiveCollaborator
      ? selectedActiveCollaborator.name
      : undefined) ??
    (activeInstance?.applicationId === browserApplication.id
      ? browserPage?.title || t("shell.scope.browser")
      : project.title);
  const inputTools = createExchangeInputToolCommands({
    closeSpeech,
    dictation: inputDictation,
    media: inputMedia,
    native: nativeInput,
    render: {
      contextKey,
      directoryScope,
      contextTitle,
      draft,
      project,
      artifact,
      preferences: prefs,
    },
    drafts: { replace: setDraft, update: updateDraft },
    currentContext,
    exchange: { showInput, setInteraction },
    focus: {
      scheduleInput: () => requestAnimationFrame(() => input.current?.focus()),
    },
    openSavedCapture: (projectId, id) => void openObject(projectId, id),
    reportInputError: (key, message) =>
      setInputErrors((old) => ({ ...old, [key]: message })),
  });
  // A personal desk remains the real input owner, but is not an explicit
  // project association. Named conversations already belong to a project.
  const detachedAssociation = inputSurfaceDetached(draft);
  const associatedApplication =
    !detachedAssociation &&
    !draft.continuation &&
    !draft.taskResult &&
    !draft.annotation
      ? inputApplicationReference(
          activeInstance ?? undefined,
          !!(
            cognitiveRequested ||
            draft.cognitiveApplication ||
            draft.cognitiveObject
          ),
        )
      : undefined;
  const associatedCollaborator =
    !detachedAssociation &&
    !artifact &&
    !deliveredScript &&
    associatedApplication?.id === collaboratorsApplication.id &&
    associatedApplication.collaboratorId
      ? (client.collaborators.find(
          (item) =>
            item.id === associatedApplication.collaboratorId &&
            item.status === "active",
        ) ?? null)
      : null;
  const associatedApplicationTitle = associatedApplication
    ? (applicationFor(
        state,
        associatedApplication.id,
        associatedApplication.version,
      )?.title ?? associatedApplication.id)
    : undefined;
  const associatedTerminal =
    !detachedAssociation &&
    !artifact &&
    !deliveredScript &&
    !draft.continuation &&
    !cognitiveRequested
      ? composerTerminalContext(
          activeInstance ?? undefined,
          project.id,
          conversationId,
          terminalContext,
        )
      : null;
  const stagedDraftAssociated =
    creating === "document" &&
    !detachedAssociation &&
    !draft.continuation &&
    !draft.taskResult &&
    !draft.annotation;
  const showPlainComposerScope =
    !detachedAssociation &&
    !!(
      draft.cognitiveApplication ||
      cognitiveRequested ||
      draft.continuation ||
      stagedDraftAssociated ||
      artifact ||
      deliveredScript ||
      activeInstance?.applicationId === browserApplication.id ||
      associatedTerminal ||
      associatedApplication ||
      spaceKind(project) === "project"
    );
  const canDetachComposerScope =
    !detachedAssociation &&
    !!(
      stagedDraftAssociated ||
      artifact ||
      deliveredScript ||
      cognitiveRequested ||
      draft.cognitiveApplication ||
      draft.cognitiveObject ||
      associatedApplication ||
      associatedTerminal ||
      draft.reading
    );
  const composerScopeTitle =
    (stagedDraftAssociated
      ? stagedDraftLabel
      : cognitive.requested
        ? (cognitive.value?.original.title ?? t("shell.scope.original"))
        : cognitiveView.requested
          ? (cognitiveSurfaceContext?.label ??
              cognitiveView.value?.manifest.title ??
              t("shell.scope.appView"))
          : undefined) ??
    artifact?.title ??
    deliveredScript?.production.title ??
    (activeInstance?.applicationId === browserApplication.id
      ? browserPage?.title || t("shell.scope.browser")
      : associatedTerminal
        ? associatedTerminal.label
        : associatedCollaborator
          ? associatedCollaborator.name
          : (associatedApplicationTitle ??
            (spaceKind(project) === "project"
              ? project.title
              : t("shell.scope.noProject"))));
  let cognitiveInputTarget: CognitiveAppApplicationTarget | undefined;
  try {
    guardCognitiveAppApplicationCommand({ operation: draft });
    if (draft.cognitiveApplication !== undefined)
      cognitiveInputTarget = parseCognitiveAppApplicationTarget(
        draft.cognitiveApplication,
      );
  } catch {
    /* Invalid restored facts stay in the original draft; no fallback selection. */
  }
  const cognitiveInputEntry =
    cognitiveInputTarget &&
    cognitiveApplications.find(
      (entry) =>
        entry.metadata.appId === cognitiveInputTarget.authority.appId &&
        entry.metadata.version === cognitiveInputTarget.authority.version &&
        entry.metadata.definitionHash ===
          cognitiveInputTarget.authority.definitionHash,
    );
  const cognitiveInputLabel = cognitiveInputTarget
    ? cognitiveInputEntry
      ? `${cognitiveInputEntry.metadata.title} · ${cognitiveInputEntry.metadata.version}`
      : t("shell.scope.appTarget")
    : undefined;
  // An explicit creation intent is the visible action, not an implicit desk
  // project's fallback name. Keep the actual scope in the invoked details.
  const composerIntentLabel = draft.intent
    ? creationIntentLabel(draft.intent)
    : undefined;
  const composerScopeDescription =
    (cognitiveInputLabel ??
      (composerIntentLabel
        ? composerIntentLabel +
          (showPlainComposerScope ? ` · ${composerScopeTitle}` : "")
        : composerScopeTitle)) +
    (draft.revision ? " · v" + draft.revision : "") +
    (associatedCollaborator
      ? ` · ${
          associatedCollaborator.role
            ? t("shell.scope.collaboratorRole", {
                role: associatedCollaborator.role,
              })
            : t("shell.scope.collaborator")
        }`
      : associatedApplication
        ? ` · ${t("shell.scope.application", {
            title: associatedApplicationTitle ?? "",
            id: associatedApplication.id,
            version: associatedApplication.version,
          })}`
        : "") +
    (associatedTerminal ? ` · ${associatedTerminal.description}` : "");
  const cognitiveInputUnavailable =
    cognitiveInputTarget &&
    (!cognitiveInputEntry ||
      !cognitiveApplicationTargets(cognitiveInputEntry).some((target) =>
        sameCognitiveAppApplicationTarget(target, cognitiveInputTarget),
      ));
  const cognitiveChoiceBlocked =
    artifact ||
    draft.continuation ||
    draft.pendingSupplement ||
    draft.continuationFailure ||
    draft.annotation ||
    draft.taskResult ||
    draft.reading ||
    draft.scriptGeneration ||
    draft.selection ||
    draft.revision != null ||
    draft.page !== undefined
      ? t("shell.scope.existingSourceBlocked")
      : undefined;
  const rememberedInspector = inspectorSelections.current.get(contextKey);
  const subjectInspector = createSubjectInspectorCommands({
    inspection: subjectInspection,
    collaboration: subjectCollaboration,
    rememberedInspector,
    workspace: state,
    historyClient: client,
    preferences: prefs,
    conversationProjectId,
    conversationId,
    compact,
    prefer,
    keepExchangeOpen,
    onNotice: setNotice,
    close: closeInspector,
  });
  const {
    openExecutions,
    openCollaboration,
    show: showInspector,
    selectSubject: selectSubjectView,
    openFromLogo: openSubjectFromLogo,
    inspectExecution,
  } = subjectInspector;
  const executionComposer = useComposerExecutionFiles(
    client,
    project &&
      client.boot &&
      !draft.continuation &&
      !draft.annotation &&
      !draft.taskResult &&
      !draft.cognitiveObject &&
      !draft.cognitiveApplication &&
      !draft.scriptGeneration &&
      !artifact &&
      !activeInstance
      ? {
          centerId: client.boot.centerId,
          principalId: client.boot.principalId,
          projectId: project.id,
          conversationId,
          firstInputId: selectedDraft?.inputId,
        }
      : undefined,
    draft,
    (change) => updateDraft(contextKey, change),
    selectedConversation?.title || project.title,
  );
  const [draftLibraryRefs, setDraftLibraryRefs] = useState<
    Record<string, LibraryRefItem[]>
  >({});
  const libraryPickerRef = useRef<LibraryReferencePickerHandle>(null);
  const libraryPickerAnchorRef = useRef<HTMLElement>(null);
  const prevSendingRef = useRef(false);
  const sendingContextRef = useRef("");
  const currentLibraryRefs = draftLibraryRefs[contextKey] ?? [];
  const currentLibraryRefIds = useMemo(
    () => new Set(currentLibraryRefs.map((ref) => ref.id)),
    [currentLibraryRefs],
  );
  useEffect(() => {
    setLibraryPicker((prev) => (prev?.mode === "at" ? null : prev));
  }, [contextKey]);
  useEffect(() => {
    if (sending) {
      prevSendingRef.current = true;
      sendingContextRef.current = contextKey;
      return;
    }
    if (prevSendingRef.current) {
      prevSendingRef.current = false;
      const sentKey = sendingContextRef.current;
      if (
        sentKey &&
        !inputErrors[sentKey] &&
        !(drafts[sentKey]?.body ?? "").trim()
      ) {
        setDraftLibraryRefs((old) => {
          if (!old[sentKey]?.length) return old;
          const next = { ...old };
          delete next[sentKey];
          return next;
        });
      }
    }
  }, [sending, contextKey, inputErrors, drafts]);

  function selectLibraryRef(item: LibraryRefItem) {
    setDraftLibraryRefs((old) => {
      const existing = old[contextKey] ?? [];
      if (existing.some((r) => r.id === item.id) || existing.length >= 8) {
        return old;
      }
      return { ...old, [contextKey]: [...existing, item] };
    });
    if (libraryPicker?.mode === "at" && libraryPicker.trigger) {
      const stripped = stripAtLibraryTrigger(draft.body, libraryPicker.trigger);
      setDraft(contextKey, {
        ...draft,
        body: stripped.text,
        revision: artifact ? (draft.revision ?? artifact.revision) : null,
      });
      requestAnimationFrame(() => {
        const el = input.current;
        if (!el) return;
        el.focus({ preventScroll: true });
        el.setSelectionRange(stripped.caret, stripped.caret);
      });
    } else {
      requestAnimationFrame(() => input.current?.focus({ preventScroll: true }));
    }
    setLibraryPicker(null);
  }

  function removeLibraryRef(id: string) {
    setDraftLibraryRefs((old) => {
      const existing = old[contextKey] ?? [];
      const filtered = existing.filter((r) => r.id !== id);
      if (filtered.length === existing.length) return old;
      const next = { ...old };
      if (filtered.length) next[contextKey] = filtered;
      else delete next[contextKey];
      return next;
    });
  }

  const stagedDraftFiles = useStagedDraftFiles(
    client,
    project?.id,
    conversationId,
  );
  const [stagedDraftAttachment, setStagedDraftAttachment] =
    useState<StagedDraftAttachment | null>(null);
  const [referencedStagedAttachments, setReferencedStagedAttachments] =
    useState<Record<string, StagedDraftAttachment>>({});
  const lastSyncedDraftRef = useRef<{
    draftId: string;
    scopeProjectId: string;
    serialized: string;
  } | null>(null);
  const syncedReferencedDraftsRef = useRef(
    new Map<
      string,
      { draftId: string; scopeProjectId: string; serialized: string }
    >(),
  );
  const recentSentStagedDraftsRef = useRef(
    new Map<
      string,
      {
        conversationId: string;
        draftId: string;
        scopeProjectId: string;
        fallbackTitle: string;
        serialized: string;
      }
    >(),
  );
  const prevAttachTriggerRef = useRef<{
    creating: typeof creating;
    contextKey: string;
  }>({ creating, contextKey });
  useEffect(() => {
    const prev = prevAttachTriggerRef.current;
    prevAttachTriggerRef.current = { creating, contextKey };
    const enteredDocument = prev.creating !== "document" && creating === "document";
    const switchedWhileDocument =
      creating === "document" && prev.contextKey !== contextKey;
    if (
      (enteredDocument || switchedWhileDocument) &&
      detachedAssociation &&
      !draft.continuation &&
      !draft.pendingSupplement
    ) {
      updateDraft(contextKey, (current) =>
        inputSurfaceDetached(current) &&
        !current.continuation &&
        !current.pendingSupplement
          ? { ...current, detachedAssociation: false }
          : current,
      );
    }
  }, [
    creating,
    contextKey,
    detachedAssociation,
    draft.continuation,
    draft.pendingSupplement,
  ]);
  const activeStagedDraftRef = useRef<{
    draftId: string;
    scopeProjectId: string;
    fallbackTitle: string;
    associated: boolean;
  }>({
    draftId: "",
    scopeProjectId: "",
    fallbackTitle: "",
    associated: false,
  });
  activeStagedDraftRef.current = {
    draftId: activeStagedDraftId,
    scopeProjectId: project?.id ?? "",
    fallbackTitle: activeStagedDraft?.title ?? "",
    associated:
      stagedDraftAssociated &&
      !!project &&
      !activeInstance &&
      !draft.cognitiveObject &&
      !draft.cognitiveApplication &&
      !draft.scriptGeneration,
  };
  useEffect(() => {
    if (
      !stagedDraftAssociated ||
      !project ||
      activeInstance ||
      draft.cognitiveObject ||
      draft.cognitiveApplication ||
      draft.scriptGeneration
    ) {
      setStagedDraftAttachment(null);
      return;
    }
    let cancelled = false;
    const targetDraftId = activeStagedDraftId;
    const targetProjectId = project.id;
    const targetFileName = activeStagedFileName;
    const targetSerialized = activeStagedSerialized;
    const immediate = lastSyncedDraftRef.current?.draftId !== targetDraftId;
    const run = async () => {
      const staged = await stagedDraftFiles.stageStagedDraftFile({
        draftId: targetDraftId,
        scopeProjectId: targetProjectId,
        fileName: targetFileName,
        content: targetSerialized,
      });
      if (cancelled) return;
      if (staged) {
        lastSyncedDraftRef.current = {
          draftId: targetDraftId,
          scopeProjectId: targetProjectId,
          serialized: targetSerialized,
        };
        setStagedDraftAttachment(staged);
      } else {
        setStagedDraftAttachment(null);
      }
    };
    if (immediate) {
      void run();
      return () => {
        cancelled = true;
      };
    }
    const timer = window.setTimeout(() => void run(), 250);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    stagedDraftAssociated,
    project?.id,
    activeInstance,
    activeStagedDraftId,
    activeStagedFileName,
    activeStagedSerialized,
    draft.cognitiveObject,
    draft.cognitiveApplication,
    draft.scriptGeneration,
    stagedDraftFiles.stageStagedDraftFile,
  ]);
  const prevCreatingDraftRef = useRef(creating);
  const prevCreatingProjectIdRef = useRef(project?.id ?? "");
  useEffect(() => {
    const prevCreating = prevCreatingDraftRef.current;
    const prevProjectId = prevCreatingProjectIdRef.current;
    prevCreatingDraftRef.current = creating;
    prevCreatingProjectIdRef.current = project?.id ?? "";
    if (
      prevCreating === "document" &&
      (creating !== "document" || prevProjectId !== (project?.id ?? "")) &&
      prevProjectId &&
      readStagedDocumentDraft(stagedDraftStorage, prevProjectId) === null
    ) {
      const staleDraftId = stagedDraftStorageId(prevProjectId);
      void stagedDraftFiles.clearStagedDraftFile({
        draftId: staleDraftId,
        scopeProjectId: prevProjectId,
      });
      if (lastSyncedDraftRef.current?.draftId === staleDraftId) {
        lastSyncedDraftRef.current = null;
      }
    }
  }, [creating, project?.id, stagedDraftStorage, stagedDraftFiles.clearStagedDraftFile]);

  const canAttachStagedFiles =
    !!project &&
    !activeInstance &&
    !draft.cognitiveObject &&
    !draft.cognitiveApplication &&
    !draft.scriptGeneration;
  const referencedStagedDrafts = useMemo(
    () =>
      currentLibraryRefs.filter(
        (item): item is LibraryRefItem & { stagedDraft: NonNullable<LibraryRefItem["stagedDraft"]> } =>
          Boolean(item.stagedDraft),
      ),
    [currentLibraryRefs],
  );
  const referencedStagedKey = useMemo(
    () =>
      referencedStagedDrafts
        .map((item) => item.stagedDraft.draftId)
        .join("|"),
    [referencedStagedDrafts],
  );
  useEffect(() => {
    if (!canAttachStagedFiles || !referencedStagedDrafts.length) {
      setReferencedStagedAttachments((old) =>
        Object.keys(old).length ? {} : old,
      );
      return;
    }
    let cancelled = false;
    const syncReferenced = async () => {
      const next: Record<string, StagedDraftAttachment> = {};
      for (const ref of referencedStagedDrafts) {
        const { draftId, scopeProjectId } = ref.stagedDraft;
        const stored = readStagedDocumentDraft(stagedDraftStorage, scopeProjectId);
        const title = stored?.title ?? ref.title;
        const markdown = stored?.markdown ?? "";
        const serialized = serializeStagedDraftMarkdown(title, markdown);
        const existing = referencedStagedAttachments[draftId];
        if (
          existing &&
          syncedReferencedDraftsRef.current.get(draftId)?.serialized === serialized
        ) {
          next[draftId] = existing;
          continue;
        }
        const staged = await stagedDraftFiles.stageStagedDraftFile({
          draftId,
          scopeProjectId,
          fileName: stagedDraftFilename(title),
          content: serialized,
        });
        if (cancelled) return;
        if (staged) {
          syncedReferencedDraftsRef.current.set(draftId, {
            draftId,
            scopeProjectId,
            serialized,
          });
          next[draftId] = staged;
        }
      }
      if (cancelled) return;
      setReferencedStagedAttachments(next);
    };
    const timer = window.setTimeout(() => void syncReferenced(), 0);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    canAttachStagedFiles,
    referencedStagedKey,
    stagedDraftVersion,
    stagedDraftStorage,
    stagedDraftFiles.stageStagedDraftFile,
  ]);
  const syncStagedDraftFromFile = useRef<() => Promise<void>>(async () => {});
  syncStagedDraftFromFile.current = async () => {
    const syncEntry = async (entry: {
      draftId: string;
      scopeProjectId: string;
      fallbackTitle: string;
      lastSerialized: string | undefined;
      onSynced: (serialized: string) => void;
    }) => {
      const disk = await stagedDraftFiles.readStagedDraftFile({
        draftId: entry.draftId,
        scopeProjectId: entry.scopeProjectId,
      });
      if (!disk || disk.content === entry.lastSerialized) return;
      const parsed = parseStagedDraftMarkdown(disk.content, entry.fallbackTitle);
      const normalizedSerialized = serializeStagedDraftMarkdown(
        parsed.title,
        parsed.markdown,
      );
      entry.onSynced(normalizedSerialized);
      const stored = readStagedDocumentDraft(
        stagedDraftStorage,
        entry.scopeProjectId,
      );
      if (
        (stored?.title ?? "") !== parsed.title ||
        (stored?.markdown ?? "") !== parsed.markdown
      ) {
        if (!stagedDraftAssociated || entry.draftId !== activeStagedDraftId) {
          stagedDraftStorage.writeLocal(entry.draftId, {
            title: parsed.title,
            markdown: parsed.markdown,
            projectId: stored?.targetProjectId ?? entry.scopeProjectId,
          });
          emitStagedDraftChanged(entry.scopeProjectId);
        }
        emitStagedDraftExternalUpdate({
          draftId: entry.draftId,
          scopeProjectId: entry.scopeProjectId,
          title: parsed.title,
          markdown: parsed.markdown,
        });
      }
    };

    const current = activeStagedDraftRef.current;
    if (
      current.associated &&
      current.scopeProjectId &&
      current.draftId &&
      lastSyncedDraftRef.current?.draftId === current.draftId
    ) {
      await syncEntry({
        draftId: current.draftId,
        scopeProjectId: current.scopeProjectId,
        fallbackTitle: current.fallbackTitle,
        lastSerialized: lastSyncedDraftRef.current?.serialized,
        onSynced: (normalizedSerialized) => {
          lastSyncedDraftRef.current = {
            draftId: current.draftId,
            scopeProjectId: current.scopeProjectId,
            serialized: normalizedSerialized,
          };
        },
      });
      if (
        activeStagedDraftRef.current.draftId !== current.draftId ||
        !activeStagedDraftRef.current.associated
      )
        return;
    }

    for (const [draftId, sent] of recentSentStagedDraftsRef.current) {
      if (sent.conversationId !== conversationId) continue;
      if (current.associated && draftId === current.draftId) continue;
      await syncEntry({
        draftId: sent.draftId,
        scopeProjectId: sent.scopeProjectId,
        fallbackTitle: sent.fallbackTitle,
        lastSerialized: sent.serialized,
        onSynced: (normalizedSerialized) => {
          sent.serialized = normalizedSerialized;
          syncedReferencedDraftsRef.current.set(draftId, {
            draftId: sent.draftId,
            scopeProjectId: sent.scopeProjectId,
            serialized: normalizedSerialized,
          });
        },
      });
    }
  };

  const latestSettledReplyKey = replies
    .filter(
      (message) =>
        (message.kind === "reply" || message.kind === "tool") &&
        !message.streaming &&
        !message.incomplete,
    )
    .map((message) => `${message.id}:${message.text.length}`)
    .at(-1);
  const settledReplyBaselineRef = useRef<{
    conversationId: string;
    key: string | undefined;
  }>({ conversationId, key: latestSettledReplyKey });
  useEffect(() => {
    const prev = settledReplyBaselineRef.current;
    if (prev.conversationId !== conversationId) {
      settledReplyBaselineRef.current = {
        conversationId,
        key: latestSettledReplyKey,
      };
      return;
    }
    if (prev.key !== latestSettledReplyKey) {
      settledReplyBaselineRef.current = {
        conversationId,
        key: latestSettledReplyKey,
      };
      void syncStagedDraftFromFile.current();
    }
  }, [conversationId, latestSettledReplyKey]);
  useEffect(() => {
    if (
      (!stagedDraftAssociated && recentSentStagedDraftsRef.current.size === 0) ||
      typeof window === "undefined"
    )
      return;
    const onFocus = () => {
      void syncStagedDraftFromFile.current();
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [stagedDraftAssociated, conversationId, latestSettledReplyKey]);

  const explicitStagedTargetId =
    composerPreferences.values.target != null
      ? (requestSettings?.workspace.targetId ??
        (composerPreferences.values.target &&
        !composerPreferences.values.target.startsWith("@")
          ? composerPreferences.values.target
          : undefined))
      : undefined;
  const effectiveLibraryRefsForBody = useMemo(() => {
    if (
      stagedDraftAssociated &&
      canAttachStagedFiles &&
      project &&
      (activeStagedTitle || activeStagedMarkdown.trim())
    ) {
      const associatedRef: LibraryRefItem = {
        id: `staged-draft:${project.id}`,
        title: activeStagedTitle || t("shell.scope.newDocDraft"),
        kind: "staged-draft",
        projectId: project.id,
        versionRef: null,
        stagedDraft: {
          draftId: activeStagedDraftId,
          scopeProjectId: project.id,
        },
      };
      if (
        !currentLibraryRefs.some(
          (r) => r.stagedDraft?.scopeProjectId === project.id,
        )
      ) {
        return [...currentLibraryRefs, associatedRef];
      }
    }
    return currentLibraryRefs;
  }, [
    stagedDraftAssociated,
    canAttachStagedFiles,
    project,
    activeStagedTitle,
    activeStagedMarkdown,
    activeStagedDraftId,
    currentLibraryRefs,
  ]);
  const composerDraftWithRefs = {
    ...draft,
    body: effectiveLibraryRefsForBody.length
      ? composeBodyWithLibraryRefs(draft.body, effectiveLibraryRefsForBody)
      : draft.body,
    model: chosenModel,
    reasoningEffort: effectiveReasoning,
  };
  let mergedComposerDraft = composerDraftWithRefs;
  if (canAttachStagedFiles) {
    if (stagedDraftAssociated && stagedDraftAttachment) {
      mergedComposerDraft = mergeStagedDraftIntoComposerDraft(
        mergedComposerDraft,
        stagedDraftAttachment,
        explicitStagedTargetId,
        composerFileLimit,
      );
    }
    for (const ref of referencedStagedDrafts) {
      const att = referencedStagedAttachments[ref.stagedDraft.draftId];
      if (!att) continue;
      mergedComposerDraft = mergeStagedDraftIntoComposerDraft(
        mergedComposerDraft,
        att,
        explicitStagedTargetId,
        composerFileLimit,
      );
    }
  }

  const { send, supplement } = createExchangeSubmissionCommands({
    lastOrdinaryInput,
    render: {
      project: codeActiveProject,
      selectedConversation,
      selectedDraft,
      draft: mergedComposerDraft,
      sending,
      uploadingDrafts,
      contextKey,
      conversationId,
      workspace: state,
      emptyDraft,
      artifact,
      activeInstance,
      browserPage,
      readingExpected,
      currentReading,
      cognitiveSurface,
      cognitiveSurfaceContext: cognitiveView.requested
        ? cognitiveSurfaceContext
        : null,
      canAuthorizeDirectories,
      directoryScope,
      directoryState,
      rightInspector,
    },
    client,
    profile,
    prepareBrowserFiles: executionComposer.prepareBrowserFiles,
    prepareBrowserDefault: executionComposer.prepareBrowserDefault,
    evaluation: sessionEvaluation.enabled
      ? { prepareInput: sessionEvaluation.prepareInput }
      : undefined,
    replies,
    execution: {
      targetExplicit: composerPreferences.values.target != null,
      executionTargetId: requestSettings?.workspace.targetId ??
        (composerPreferences.values.target && !composerPreferences.values.target.startsWith("@")
          ? composerPreferences.values.target
          : executionComposer.currentBrowserTargetId),
      permissionMode:
        (canChooseRequestApproval &&
          !(requestSettings && !requestSettings.canUpdate && requestSettings.readOnlyReason !== "not_started"))
          ? composerPreferences.values.approval ??
            (requestSettings?.permissionMode === "custom" ? undefined : requestSettings?.permissionMode) ??
            (selectedDraft ? "request_approval" : undefined)
          : undefined,
    },
    feedback: {
      sendPending,
      currentContext,
      setSending,
      setInputErrors,
      setRevealedInputs,
      setAnnotationRefresh,
    },
    dictationControls,
    drafts: { replace: setDraft, update: updateDraft },
    exchange: {
      setMobileCollaboration,
      showSentInput,
      requestSentInputFocus,
      showInput,
    },
    inspector: { openCollaboration, closeInspector },
    onNotice: setNotice,
    focusAfterSupplement: () =>
      requestAnimationFrame(() =>
        input.current?.focus({ preventScroll: true }),
      ),
  });
  const pendingStagedSendRef = useRef<{
    asAnnotation: boolean;
    mode: Parameters<typeof send>[1];
  } | null>(null);
  useEffect(() => {
    const pending = pendingStagedSendRef.current;
    if (!pending) return;
    const needAssociated =
      stagedDraftAssociated && canAttachStagedFiles && !stagedDraftAttachment;
    const missingReferenced =
      canAttachStagedFiles &&
      referencedStagedDrafts.some(
        (ref) => !referencedStagedAttachments[ref.stagedDraft.draftId],
      );
    if (needAssociated || missingReferenced) return;
    pendingStagedSendRef.current = null;
    void send(pending.asAnnotation, pending.mode);
  }, [
    stagedDraftAttachment,
    referencedStagedAttachments,
    stagedDraftAssociated,
    canAttachStagedFiles,
    referencedStagedDrafts,
  ]);
  function openDocumentDraft(draftProjectId?: string) {
    if (draftProjectId && project && draftProjectId !== project.id) {
      if (prefs.view === "content") selectContentScope(draftProjectId);
      else prefer({ projectId: draftProjectId });
    }
    if (
      inputSurfaceDetached(draft) &&
      !draft.continuation &&
      !draft.pendingSupplement
    ) {
      updateDraft(contextKey, (current) => ({
        ...current,
        detachedAssociation: false,
      }));
    }
    setCreating("document");
  }
  function openStagedDraftByProject(scopeProjectId: string) {
    const existing = readStagedDocumentDraft(stagedDraftStorage, scopeProjectId);
    if (!existing) {
      setNotice(t("shell.notice.stagedDraftChanged"));
      return;
    }
    openDocumentDraft(scopeProjectId);
  }
  async function sendWithStagedDraft(
    asAnnotation: boolean,
    mode?: Parameters<typeof send>[1],
    options?: { preserveReadingPosition?: boolean },
  ) {
    const follow = shouldFollowOnSend({
      preserveReadingPosition: options?.preserveReadingPosition,
      asAnnotation,
      conversationId,
      textQuotes: mergedComposerDraft.textQuotes,
    });
    setRevealedFollow((old) =>
      old[conversationId] === follow
        ? old
        : { ...old, [conversationId]: follow },
    );
    const hasSendableContent = Boolean(
      draft.body.trim() ||
        mergedComposerDraft.body.trim() ||
        draft.attachments?.length ||
        draft.browserFiles?.length ||
        draft.browserWorkspace ||
        draft.executionFiles?.length ||
        draft.textQuotes?.length ||
        currentLibraryRefs.length ||
        effectiveLibraryRefsForBody.length,
    );
    const canStartSend = Boolean(
      project &&
        !selectedConversation?.archivedAt &&
        !sending &&
        !sendPending.current &&
        !uploadingDrafts[contextKey] &&
        !exchangeDraftLengthError(
          draft,
          !!(asAnnotation && artifact && draft.selection && draft.revision),
        ) &&
        hasSendableContent,
    );
    if (follow && canStartSend) {
      setRevealNonces((old) => ({
        ...old,
        [conversationId]: (old[conversationId] ?? 0) + 1,
      }));
    }
    if (!asAnnotation && canAttachStagedFiles && project) {
      let awaitingStateCommit = false;
      if (stagedDraftAssociated) {
        if (!stagedDraftAttachment) {
          const staged = await stagedDraftFiles.stageStagedDraftFile({
            draftId: activeStagedDraftId,
            scopeProjectId: project.id,
            fileName: activeStagedFileName,
            content: activeStagedSerialized,
          });
          if (staged) {
            lastSyncedDraftRef.current = {
              draftId: activeStagedDraftId,
              scopeProjectId: project.id,
              serialized: activeStagedSerialized,
            };
            setStagedDraftAttachment(staged);
            awaitingStateCommit = true;
          }
        } else if (
          lastSyncedDraftRef.current?.serialized !== activeStagedSerialized
        ) {
          const staged = await stagedDraftFiles.stageStagedDraftFile({
            draftId: activeStagedDraftId,
            scopeProjectId: project.id,
            fileName: activeStagedFileName,
            content: activeStagedSerialized,
          });
          if (staged) {
            lastSyncedDraftRef.current = {
              draftId: activeStagedDraftId,
              scopeProjectId: project.id,
              serialized: activeStagedSerialized,
            };
            setStagedDraftAttachment(staged);
          }
        }
      }
      if (referencedStagedDrafts.length) {
        const added: Record<string, StagedDraftAttachment> = {};
        for (const ref of referencedStagedDrafts) {
          const { draftId, scopeProjectId } = ref.stagedDraft;
          const stored = readStagedDocumentDraft(stagedDraftStorage, scopeProjectId);
          const title = stored?.title ?? ref.title;
          const serialized = serializeStagedDraftMarkdown(
            title,
            stored?.markdown ?? "",
          );
          const hadAttachment = Boolean(referencedStagedAttachments[draftId]);
          if (
            !hadAttachment ||
            syncedReferencedDraftsRef.current.get(draftId)?.serialized !== serialized
          ) {
            const staged = await stagedDraftFiles.stageStagedDraftFile({
              draftId,
              scopeProjectId,
              fileName: stagedDraftFilename(title),
              content: serialized,
            });
            if (staged) {
              syncedReferencedDraftsRef.current.set(draftId, {
                draftId,
                scopeProjectId,
                serialized,
              });
              added[draftId] = staged;
              if (!hadAttachment) awaitingStateCommit = true;
            }
          }
          recentSentStagedDraftsRef.current.delete(draftId);
          recentSentStagedDraftsRef.current.set(draftId, {
            conversationId,
            draftId,
            scopeProjectId,
            fallbackTitle: title,
            serialized,
          });
          while (recentSentStagedDraftsRef.current.size > 6) {
            const oldestKey = recentSentStagedDraftsRef.current.keys().next().value;
            if (!oldestKey) break;
            recentSentStagedDraftsRef.current.delete(oldestKey);
          }
        }
        if (Object.keys(added).length) {
          setReferencedStagedAttachments((old) => ({ ...old, ...added }));
        }
      }
      if (awaitingStateCommit) {
        pendingStagedSendRef.current = { asAnnotation, mode };
        return;
      }
    }
    await send(asAnnotation, mode);
  }
  const agentName =
    (profile.snapshot?.agent.available && profile.snapshot.agent.enabled
      ? profile.snapshot.agent.data.name
      : undefined) ??
    client.boot!.workspace.actants.find((actor) => actor.kind === "agent")
      ?.name ??
    "Morphz";
  function openQuestion(thread: Parameters<UserInputDialogHandle["open"]>[0]) {
    if (rightInspector.mode === "overlay") closeInspector();
    showInput();
    questionDialogs.current?.open(thread);
  }
  async function supplementOrReply(target: Parameters<typeof supplement>[0]) {
    const asking = client.boot!.runtime.activity?.threads.find(
      (thread) =>
        thread.id === target.threadId &&
        thread.continuation?.generation === target.generation &&
        !!thread.userInputRequest,
    );
    if (asking) {
      openQuestion(asking);
      return;
    }
    questionDialogs.current?.close();
    await supplement(target);
  }
  // Both expanded and collapsed entries use the same admission and command.
  // A comment is already input; revealing the textarea is not a prerequisite.
  const sendAction = draft.continuation
    ? draft.pendingSupplement
      ? "checkSupplement"
      : "supplement"
    : draft.annotation
      ? "annotation"
      : draft.taskResult
        ? "taskResult"
        : client.boot!.runtime.configured
          ? "message"
          : "save";
  const draftLengthError = exchangeDraftLengthError(
    draft,
    !!(draft.annotation && artifact && draft.selection && draft.revision),
  );
  const sendDisabled =
    (!draft.body.trim() &&
      !draft.attachments?.length &&
      !draft.browserFiles?.length &&
      !draft.browserWorkspace &&
      !draft.executionFiles?.length &&
      !draft.textQuotes?.length &&
      !currentLibraryRefs.length) ||
    sending ||
    !!draftLengthError ||
    cognitiveInputBlocked ||
    (selectedDraft &&
      client.boot?.localSavedInputIds.includes(selectedDraft.inputId)) ||
    !!uploadingDrafts[contextKey] ||
    (!draft.continuation &&
      canAuthorizeDirectories &&
      (directoryState.scope !== directoryScope || !directoryState.ready)) ||
    !client.online;
  const sendDisabledReason = !client.online
    ? t("shell.composer.offlineDisabled")
    : sending
      ? t("shell.composer.sending")
      : uploadingDrafts[contextKey]
        ? t("shell.composer.uploading")
        : draftLengthError
          ? draftLengthError
          : cognitiveInputBlocked
            ? t("shell.composer.appViewBlocked")
            : undefined;
  const sendButton = (
    <ComposerSendButton
      action={sendAction}
      collapsed={!inputVisible}
      sending={sending}
      disabled={Boolean(sendDisabled)}
      disabledReason={sendDisabledReason}
      shortcut={prefs.sendShortcut}
      bindings={prefs.sendBindings}
      onSend={(mode) => {
        if (!cognitiveInputBlocked)
          void sendWithStagedDraft(draft.annotation === true, mode);
      }}
    />
  );
  const presence = subjectLogoState(
    client.boot!.runtime,
    client.online,
    stream,
    [
      ...client.boot!.outputs.map((output) => output.inputId),
      ...client.boot!.scriptOutputs.map((output) => output.inputId),
    ],
  );
  const collapsedState = inputVisible
    ? undefined
    : collapsedComposerState({
        runtime: client.boot!.runtime,
        online: client.online,
        inputs,
        messages: replies,
        streamConnected: stream.connected,
        outputInputIds: [
          ...conversationRead.outputs,
          ...conversationRead.scriptOutputs,
        ].map((output) => output.inputId),
        unseenReply,
        workspace: state,
      });
  const inspectorViewOptions: ComposerOption[] = [
    {
      label: t("shell.inspector.executions"),
      icon: <ListChecks />,
      onSelect: openExecutions,
      pressed: !!executions,
    },
    {
      label: t("shell.inspector.agentSettings", { agent: agentName }),
      icon: <SlidersHorizontal />,
      onSelect: () => selectSubjectView("settings"),
      pressed: subjectView === "settings",
    },
    ...(artifact
      ? [
          {
            label: t("shell.inspector.annotations"),
            icon: <MessageSquareText />,
            onSelect: openCollaboration,
            pressed: collaborationVisible,
          },
        ]
      : []),
  ];
  const { inspectorTitle, activityScope } = subjectInspectorPresentation({
    executions,
    understandingOpen,
    collaborationVisible,
    conversationProjectId,
    conversationId,
  });
  const inspectorControls = (
    <div className="workspace-inspector-controls">
      <SidebarToggle
        className="inspector-toggle"
        side="right"
        expanded={inspectorOpen}
        controls="workspace-inspector"
        title={
          inspectorOpen
            ? t("shell.inspector.hideTitle", { title: inspectorTitle })
            : t("shell.inspector.showTitle", { title: inspectorTitle })
        }
        onClick={inspectorOpen ? closeInspector : showInspector}
      />
    </div>
  );
  const connectionLabel = !client.online
    ? t("shell.connection.appOffline")
    : client.boot!.runtime.connected
      ? t("shell.connection.agentConnected")
      : client.boot!.runtime.configured
        ? t("shell.connection.agentError")
        : t("shell.connection.agentDisconnected");
  const identityLabel =
    (profile.snapshot?.human.available && profile.snapshot.human.enabled
      ? profile.snapshot.human.data.name
      : undefined) ?? actorName(state, client.boot!.actantId);
  const connected = client.online && client.boot!.runtime.connected;
  const websiteContext =
    typeof window !== "undefined"
      ? {
          pathname: window.location.pathname,
          cloudWorkspaceProjection:
            client.boot!.capabilities.cloudWorkspaceProjection,
          hasDesktopBridge: Boolean(window.morphzDesktop),
        }
      : null;
  const websiteHomeHref = websiteContext
    ? hostedWebsiteHomeHref(websiteContext)
    : undefined;
  const websiteLogoutTarget = websiteContext
    ? hostedWebsiteLogoutTarget(websiteContext)
    : undefined;
  const welcomeOpen = previewWelcomeOpen;
  const workspaceReadyForTour = client.boot !== null;
  useEffect(() => {
    if (
      autoTourTriggeredRef.current ||
      welcomeOpen ||
      !workspaceReadyForTour ||
      typeof window === "undefined" ||
      !window.morphzDesktop?.cloud ||
      cloudState?.tourCompleted !== false ||
      cloudState?.lockedToArgs
    ) {
      return;
    }
    const timer = window.setTimeout(() => {
      autoTourTriggeredRef.current = true;
      setTourOpen(true);
    }, 180);
    return () => window.clearTimeout(timer);
  }, [
    welcomeOpen,
    workspaceReadyForTour,
    cloudState?.tourCompleted,
    cloudState?.lockedToArgs,
  ]);
  async function handleChooseLocalWelcome() {
    setPreviewWelcomeOpen(false);
    window.setTimeout(() => setTourOpen(true), 160);
  }
  function handleFinishTour() {
    setTourOpen(false);
    if (
      cloudState?.tourCompleted === false &&
      window.morphzDesktop?.cloud?.setTourCompleted
    ) {
      void window.morphzDesktop.cloud.setTourCompleted(true).catch(() => {});
    }
  }
  const isCloudWorkspaceSurface = Boolean(
    client.boot?.capabilities.cloudWorkspaceProjection ||
      cloudState?.mode === "cloud",
  );
  const canAddLocalExecutionNode = Boolean(
    !isCloudWorkspaceSurface &&
      typeof window !== "undefined" &&
      window.morphzDesktop?.localEdge &&
      client.boot?.capabilities.runtime,
  );
  const openAddExecutionNode =
    isCloudWorkspaceSurface || canAddLocalExecutionNode
      ? () => setAddNodeDialogOpen(true)
      : undefined;
  const profileMenu = {
    name: identityLabel,
    avatarSrc: profile.media.human?.original,
    avatarPosterSrc: profile.media.human?.poster,
    avatarAnimated: (profile.snapshot?.human.avatar.media?.frames ?? 1) > 1,
    allowMotion: prefs.motion !== "reduce",
    onProfile: () => {
      openSettingsSection("profile");
    },
    status: connectionLabel,
    connected,
    unreadNotifications,
    onSearch: () => {
      setMobileNavOpen(false);
      setSearchOpen(true);
    },
    onAppearance: () => {
      openSettingsSection("appearance");
    },
    onNotifications: () => {
      setMobileNavOpen(false);
      setNotificationsOpen(true);
    },
    onSettings: () => {
      openSettingsSection("general");
    },
    onCloudWorkspace:
      typeof window !== "undefined" &&
      (window.morphzDesktop?.cloud ||
        client.boot?.capabilities.cloudWorkspaceProjection)
        ? window.morphzDesktop?.cloud && !cloudState?.hasSession
          ? () => {
              setMobileNavOpen(false);
              setCloudLoginOpen(true);
            }
          : () => {
              openSettingsSection("cloud");
            }
        : undefined,
    cloudActionKind:
      typeof window !== "undefined" &&
      window.morphzDesktop?.cloud &&
      !cloudState?.hasSession
        ? ("login" as const)
        : ("cloud" as const),
    cloudLabel:
      typeof window !== "undefined" && window.morphzDesktop?.cloud
        ? cloudState?.hasSession
          ? t("shell.cloud.account")
          : t("shell.cloud.login")
        : t("shell.cloud.executionNode"),
    cloudBadge:
      typeof window !== "undefined" && window.morphzDesktop?.cloud
        ? cloudState?.hasSession
          ? cloudState.mode === "cloud"
            ? t("shell.cloud.badgeCloud")
            : t("shell.cloud.badgeLocal")
          : undefined
        : client.boot?.capabilities.cloudWorkspaceProjection
          ? t("shell.cloud.badgeCloud")
          : undefined,
    onLogout: client.boot!.capabilities.teamAuthentication
      ? () => void client.logout().catch((e) => setNotice(e.message))
      : websiteLogoutTarget
        ? () =>
            void logoutHostedWebWorkspace(websiteLogoutTarget).catch((e) =>
              setNotice(
                e instanceof Error ? e.message : t("shell.auth.logoutFailed"),
              ),
            )
        : undefined,
  };
  const hasDesktopBrowser =
    !client.boot?.capabilities.cloudWorkspaceProjection ||
    (typeof window !== "undefined" && Boolean(window.morphzDesktop?.browser));
  const reinstallableBuiltinEntries = useMemo(
    () =>
      uninstalledBuiltinApplications(
        eligibleApplicationDirectory.entries,
        prefs.uninstalledApplications,
        { hasDesktopBrowser },
      ),
    [
      eligibleApplicationDirectory.entries,
      prefs.uninstalledApplications,
      hasDesktopBrowser,
    ],
  );
  const sidebarCatalogEntries = useMemo(
    () => catalogWithCoreSurfaceEntries(visibleApplicationDirectory.entries),
    [visibleApplicationDirectory.entries],
  );
  const dockCatalogEntries = useMemo(
    () => catalogWithCoreSurfaceEntries(visibleApplicationDirectory.quickEntries),
    [visibleApplicationDirectory.quickEntries],
  );
  const visibleSidebarCatalog = useMemo(
    () =>
      filterSidebarCatalog(sidebarCatalogEntries, {
        hasDesktopBrowser,
      }),
    [sidebarCatalogEntries, hasDesktopBrowser],
  );
  const visibleSidebarCatalogKeys = useMemo(
    () => visibleSidebarCatalog.map(presentationKey),
    [visibleSidebarCatalog],
  );
  const visibleSidebarApps = useMemo(
    () =>
      sidebarPresentationApplications(
        visibleApplicationDirectory.entries,
        prefs.sidebarApplications,
        { hasDesktopBrowser },
      ),
    [
      visibleApplicationDirectory.entries,
      prefs.sidebarApplications,
      hasDesktopBrowser,
    ],
  );
  const sidebarVisible = visibleSidebarApps.length > 0;
  useEffect(() => {
    if (!sidebarVisible && mobileNavOpen) setMobileNavOpen(false);
  }, [sidebarVisible, mobileNavOpen]);

  const savedSidebarKeys = effectiveSidebarKeys(prefs.sidebarApplications);
  const effectiveDockKeys = useMemo(
    () =>
      prefs.dockApplications ??
      pinnedPresentationApplications(dockCatalogEntries, undefined, {
        includeBrowser: hasDesktopBrowser,
        includeExperimental: prefs.experimentalApps,
      }).map(presentationKey),
    [
      prefs.dockApplications,
      dockCatalogEntries,
      hasDesktopBrowser,
      prefs.experimentalApps,
    ],
  );
  const requestedCognitiveViewKey =
    prefs.cognitiveLocation?.kind === "view"
      ? cognitiveEntryKeyForSlot(prefs.cognitiveLocation.slot)
      : null;
  const activeCognitiveKey = cognitiveView.value
    ? `cognitive:${cognitiveView.value.authority.appId}@${cognitiveView.value.authority.version}#${cognitiveView.value.authority.definitionHash}`
    : requestedCognitiveViewKey;
  const openRunningInstances = useMemo(
    () =>
      state.applicationInstances.filter(
        (i) =>
          i.status === "open" &&
          state.projects.some(
            (p) => p.id === i.workspaceId && !p.deletedAt && !p.archivedAt,
          ),
      ),
    [state.applicationInstances, state.projects],
  );
  const openRunningCognitiveKeys = useMemo(() => {
    const activeProjectIds = new Set(
      state.projects
        .filter((p) => !p.deletedAt && !p.archivedAt)
        .map((p) => p.id),
    );
    const keys: string[] = [];
    for (const view of runningCognitiveViews) {
      if (!activeProjectIds.has(view.slot.projectId)) continue;
      const entry = sidebarCatalogEntries.find(
        (candidate) =>
          candidate.kind === "cognitive" && candidate.key === view.key,
      );
      if (!entry || entry.kind !== "cognitive") continue;
      if (!isCognitivePinOpenable(entry) && view.key !== activeCognitiveKey) {
        continue;
      }
      keys.push(view.key);
    }
    if (activeCognitiveKey && !keys.includes(activeCognitiveKey)) {
      keys.push(activeCognitiveKey);
    }
    return keys;
  }, [
    runningCognitiveViews,
    state.projects,
    sidebarCatalogEntries,
    activeCognitiveKey,
  ]);
  const allRunningEntries = useMemo(
    () =>
      runningApplicationEntries(
        sidebarCatalogEntries,
        openRunningInstances,
        openRunningCognitiveKeys,
      ),
    [sidebarCatalogEntries, openRunningInstances, openRunningCognitiveKeys],
  );
  const allRunningKeys = useMemo(
    () => allRunningEntries.map(presentationKey),
    [allRunningEntries],
  );
  const sidebarUnpinnedRunningEntries = useMemo(
    () =>
      unpinnedRunningApplicationEntries(
        allRunningEntries,
        visibleSidebarApps.map(presentationKey),
      ),
    [allRunningEntries, visibleSidebarApps],
  );
  const dockUnpinnedRunningEntries = useMemo(
    () => unpinnedRunningApplicationEntries(allRunningEntries, effectiveDockKeys),
    [allRunningEntries, effectiveDockKeys],
  );

  function openCoreSurface(view: CoreSurfaceView) {
    setMobileNavOpen(false);
    navigate(view);
    if (view === "dialogue" && dialogueSpace) {
      if (prefs.selectedConversations?.[dialogueSpace.id] !== dialogueSpace.id) {
        prefer({
          selectedConversations: {
            ...prefs.selectedConversations,
            [dialogueSpace.id]: dialogueSpace.id,
          },
        });
      }
    }
  }
  function openChannelConversation(account: ChannelAccountView) {
    setMobileNavOpen(false);
    applyActiveChannelAccount(account);
    navigate("dialogue");
    prefer({
      selectedConversations: {
        ...prefs.selectedConversations,
        [account.projectId]: account.conversationId,
      },
    });
  }
  function activateCollaboratorsApp() {
    setMobileNavOpen(false);
    const deskId = personalSpace("desk")?.id;
    const existing = deskId
      ? state?.applicationInstances.find(
          (i) =>
            i.status === "open" &&
            i.workspaceId === deskId &&
            i.applicationId === collaboratorsApplication.id &&
            i.applicationVersion === collaboratorsApplication.version,
        )
      : undefined;
    if (existing && deskId) {
      prefer({
        view: "desk",
        projectId: deskId,
        projectOpen: false,
        artifactId: null,
        artifactRevision: null,
        scriptLocation: null,
        cognitiveLocation: null,
        readerMode: false,
        applications: {
          ...prefs.applications,
          [deskId]: existing.id,
        },
      });
      return;
    }
    void launchDockApplication(collaboratorsApplication).catch((error) =>
      setNotice(
        error instanceof Error
          ? error.message
          : t("shell.notice.collabAppOpenFailed"),
      ),
    );
  }
  function openCollaboratorsOverview() {
    setCollaboratorView({ collaboratorId: null, tab: "chat" });
    activateCollaboratorsApp();
  }
  function openCollaboratorInWorkspace(
    collaboratorId: string,
    tab?: "chat" | "tasks" | "settings",
  ) {
    setCollaboratorView((prev) => ({
      collaboratorId,
      tab: resolveNextCollaboratorTab({
        nextCollaboratorId: collaboratorId,
        currentCollaboratorId: prev.collaboratorId,
        currentTab: prev.tab,
        explicitTab: tab,
      }),
    }));
    activateCollaboratorsApp();
  }
  function openCollaboratorsCreate() {
    setCollaboratorView({ collaboratorId: null, tab: "chat" });
    setCollaboratorCreateNonce((n) => n + 1);
    activateCollaboratorsApp();
  }
  function openCollaboratorConversation(collaborator: CollaboratorView) {
    openCollaboratorInWorkspace(collaborator.id, "chat");
  }
  async function openObjectSource(request: SourceRequest) {
    if (!origin.isActive() || !client.boot) return;
    const generation = navigation.beginIntent();
    const identity = client.boot.csrfToken;
    const current = () =>
      origin.isActive() &&
      navigation.isCurrent(generation) &&
      client.getSnapshot()?.csrfToken === identity;
    try {
      const { source } = await readReferenceSource(identity, request);
      if (!current()) return;
      const { projectId, conversationId: id, inputId } = source;
      if (projectId !== dialogueSpace?.id) {
        await client.resolveProjectReference(projectId);
        if (!current()) return;
      }
      const jump = {
        conversationId: id,
        messageId: inputId,
        token: crypto.randomUUID(),
        identity,
      };
      if (projectId === dialogueSpace?.id) {
        if (isCollaboratorConversationId(id)) {
          const owner = client.collaborators.find(
            (c) => c.conversationId === id,
          );
          if (!owner) throw Error();
          openCollaboratorConversation(owner);
        } else {
          navigate("dialogue");
          prefer({
            selectedConversations: {
              ...prefs.selectedConversations,
              [projectId]: id,
            },
          });
        }
      } else selectConversation(projectId, id, true);
      setSourceJump(jump);
      keepExchangeOpen();
    } catch {
      if (current()) setNotice(t("shell.notice.messageNotFound"));
    }
  }
  async function openResourceReference(ref: ResourceAddress) {
    if (!origin.isActive()) return;
    if (ref.kind === "content") {
      await openUser(ref.id, ref.revision);
      return;
    }
    const generation = navigation.beginIntent();
    const current = () => origin.isActive() && navigation.isCurrent(generation);
    try {
      if (ref.kind === "task") {
        await client.resolveTaskReference(ref.id);
        if (!current()) return;
        setSelectedInboxTask((prev) => ({
          id: ref.id,
          seq: (prev?.seq ?? 0) + 1,
        }));
        navigate("inbox");
      } else if (ref.kind === "project") {
        await client.resolveProjectReference(ref.id);
        if (current()) openProject(ref.id);
      } else {
        if (ref.projectId !== dialogueSpace?.id) {
          await client.resolveProjectReference(ref.projectId);
          if (!current()) return;
        }
        await client.readConversationHistoryPage(
          ref.projectId,
          ref.id,
          undefined,
          AbortSignal.timeout(15000),
        );
        if (!current()) return;
        if (ref.projectId !== dialogueSpace?.id) {
          selectConversation(ref.projectId, ref.id);
        } else if (isCollaboratorConversationId(ref.id)) {
          const collaborator = client.collaborators.find(
            (c) => c.conversationId === ref.id,
          );
          if (!collaborator)
            throw new Error(t("shell.notice.collaboratorChatUnavailable"));
          openCollaboratorConversation(collaborator);
        } else {
          navigate("dialogue");
          prefer({
            selectedConversations: {
              ...prefs.selectedConversations,
              [ref.projectId]: ref.id,
            },
          });
        }
      }
    } catch (error) {
      if (current())
        setNotice(
          error instanceof Error
            ? error.message
            : t("shell.notice.resourceUnavailable"),
        );
    }
  }
  const [activeAppContributionId, setActiveAppContributionId] = useState<string | null>(null);
  const codeAppForeground =
    applicationWorkspaceOpen &&
    !cognitiveRequested &&
    !artifact &&
    creating !== "document" &&
    activeInstance?.applicationId === codeAppManifest.id;
  const codeInSidebar =
    visibleSidebarApps.some((e) => e.key === CODE_SIDEBAR_KEY) ||
    sidebarUnpinnedRunningEntries.some((e) => e.key === CODE_SIDEBAR_KEY);
  const codeSidebarExpanded =
    codeInSidebar &&
    ((prefs.sidebar && !leftSidebar.compact) || mobileNavOpen) &&
    isSidebarAppExpanded(prefs.sidebarExpandedApps, CODE_SIDEBAR_KEY);
  const codeAvailableProjects = useMemo(
    () =>
      Array.from(
        (state?.projects ?? [])
          .filter(
            (p) =>
              spaceKind(p) === "project" && projectStatus(p) === "active",
          )
          .reduce(
            (map, p) => (map.has(p.id) ? map : map.set(p.id, p)),
            new Map<string, NonNullable<typeof state>["projects"][number]>(),
          )
          .values(),
      )
        .sort(
          (a, b) =>
            projectActivityAt(b).localeCompare(projectActivityAt(a)) ||
            compareLocaleStrings(a.title, b.title),
        )
        .map((p) => ({
          id: p.id,
          title: p.title,
          ...(p.description ? { description: p.description } : {}),
          contextMode: p.contextMode ?? "shared",
          createdAt: p.createdAt,
          updatedAt: projectActivityAt(p),
        })),
    [state?.projects],
  );
  const codeContributionEligible =
    codeAppForeground &&
    ownerPanel !== "monitor" &&
    !(inspectorOwner.foregroundDocument && artifact);
  const inspectorCodeVisible =
    inspectorOpen &&
    codeContributionEligible &&
    activeAppContributionId === CODE_INSPECTOR_PANEL_ID;

  useEffect(() => {
    if ((!codeContributionEligible || !inspectorOpen) && activeAppContributionId === CODE_INSPECTOR_PANEL_ID) {
      setActiveAppContributionId(null);
    }
  }, [codeContributionEligible, inspectorOpen, activeAppContributionId]);

  const genericCognitiveAppId =
    cognitiveView.requested && cognitiveInspectorPanel
      ? (cognitiveView.value?.binding.appId ?? null)
      : null;
  const genericInspectorOwner = resolveGenericInspectorOwner({
    activeAppId: genericCognitiveAppId,
    activeAppDeclaresInspector: Boolean(
      genericCognitiveAppId && cognitiveInspectorPanel,
    ),
    preferredOwner:
      ownerPanel === "monitor"
        ? "monitor"
        : inspectorOwner.foregroundDocument && artifact
          ? "annotations"
          : genericCognitiveAppId
            ? `app:${genericCognitiveAppId}`
            : null,
    monitorOpen: ownerPanel === "monitor",
    annotationsAvailable: Boolean(inspectorOwner.foregroundDocument && artifact),
    annotationsOpen: Boolean(inspectorOwner.foregroundDocument && artifact),
  });
  const handleSelectAppContribution = useCallback(
    (id: string | null) => {
      setActiveAppContributionId(id);
      if (id !== null && !inspectorOpen) {
        selectSubjectView("activity");
      }
    },
    [inspectorOpen, selectSubjectView],
  );

  const openCodeWithProject = useCallback(
    async (targetProjectId: string | null, targetConversationId?: string) => {
      try {
        selectCodeProject(targetProjectId);
        const deskId = personalSpace("desk")?.id;
        if (!deskId) return;
        const targetProj = targetProjectId
          ? state?.projects.find((p) => p.id === targetProjectId)
          : undefined;
        const teamAuth = Boolean(client.boot?.capabilities.teamAuthentication);
        const isIsolated = !teamAuth && targetProj?.contextMode === "isolated";
        const defaultDialogueId = state?.projects.find(
          (p) =>
            p.kind === "dialogue" &&
            p.ownerPrincipalId === client.boot?.principalId,
        )?.id;
        const defaultConvId =
          targetProjectId
            ? !teamAuth && !isIsolated
              ? (defaultDialogueId ?? targetProjectId)
              : targetProjectId
            : undefined;
        const resolvedConvId = targetConversationId ?? defaultConvId;
        const interactionKey =
          resolvedConvId && targetProjectId && resolvedConvId === defaultConvId
            ? targetProjectId
            : resolvedConvId;
        const existing = state?.applicationInstances.find(
          (i) =>
            i.status === "open" &&
            i.workspaceId === deskId &&
            i.applicationId === codeAppManifest.id &&
            i.applicationVersion === codeAppManifest.version,
        );
        const instanceId =
          existing?.id ??
          (
            await client.execute({
              type: "launch-application",
              workspaceId: deskId,
              applicationId: codeAppManifest.id,
              applicationVersion: codeAppManifest.version,
            })
          ).entityId;
        prefer({
          view: "desk",
          projectId: deskId,
          projectOpen: false,
          artifactId: null,
          artifactRevision: null,
          scriptLocation: null,
          cognitiveLocation: null,
          readerMode: false,
          applications: {
            ...prefs.applications,
            [deskId]: instanceId,
          },
          ...(targetProjectId && resolvedConvId
            ? {
                selectedConversations: {
                  [targetProjectId]: resolvedConvId,
                },
                ...(interactionKey
                  ? {
                      interactions: {
                        [interactionKey]: targetConversationId
                          ? prefs.interactions?.[interactionKey] === "history"
                            ? "history"
                            : "recent"
                          : "hidden",
                      },
                    }
                  : {}),
              }
            : {}),
        });
        const legacyProjectCodeInstances = openRunningInstances.filter(
          (i) =>
            i.applicationId === codeAppManifest.id &&
            i.applicationVersion === codeAppManifest.version &&
            i.workspaceId !== deskId,
        );
        for (const legacy of legacyProjectCodeInstances) {
          void client
            .execute({
              type: "close-application",
              instanceId: legacy.id,
              expectedRevision: legacy.revision,
            })
            .catch(() => {});
        }
      } catch (error) {
        setNotice(
          error instanceof Error
            ? error.message
            : t("shell.notice.codeAppOpenFailed"),
        );
      }
    },
    [
      selectCodeProject,
      client,
      prefs.applications,
      prefs.interactions,
      state?.applicationInstances,
      state?.projects,
      openRunningInstances,
    ],
  );

  const openCodeApplication = useCallback(() => {
    void openCodeWithProject(selectedCodeProjectId);
  }, [openCodeWithProject, selectedCodeProjectId]);

  const openTerminalApplication = useCallback(() => {
    void launchDockApplication(terminalAppManifest).catch((error) =>
      setNotice(
        error instanceof Error
          ? error.message
          : t("shell.notice.terminalAppOpenFailed"),
      ),
    );
  }, [launchDockApplication]);

  const codeWorkspace = useCodeWorkspaceController({
    client,
    projectId: codeProject?.id ?? project?.id ?? conversationProjectId,
    activeProjectTitle: codeProject?.title ?? null,
    conversationId:
      codeProject && (selectedDraft || conversationProjectId !== codeProject.id)
        ? undefined
        : conversationId,
    isProjectWorkspace: Boolean(codeProject),
    messages: replies,
    knownGrants:
      directoryState.scope === directoryScope && directoryState.ready
        ? directoryState.grants
        : undefined,
    canAuthorizeDirectories,
    codeActive: codeAppForeground,
    sidebarExpanded: codeSidebarExpanded,
    inspectorCodeVisible,
    onNotice: setNotice,
    onOpenCodeApp: openCodeApplication,
    onOpenInspectorWorkspace: () => handleSelectAppContribution(CODE_INSPECTOR_PANEL_ID),
    onSwitchWorkspace: (target) => {
      setMobileNavOpen(false);
      if (target.kind === "quick") {
        return openCodeWithProject(null);
      }
      return openCodeWithProject(target.projectId);
    },
    onCodeProjectRemoved: (removedProjectId, nextProjectId) => {
      if (removedProjectId === selectedCodeProjectId) {
        selectCodeProject(nextProjectId);
      }
    },
    onDirectoriesChanged: () => {
      setDirectoryState((prev) => ({ ...prev, ready: false }));
    },
    onProjectAdded: () => {
      if (!isSidebarAppExpanded(prefs.sidebarExpandedApps, CODE_SIDEBAR_KEY)) {
        prefer({
          sidebarExpandedApps: {
            ...(prefs.sidebarExpandedApps ?? {}),
            [CODE_SIDEBAR_KEY]: true,
          },
        });
      }
    },
  });

  useEffect(() => {
    if (
      !codeAppForeground ||
      !codeWorkspace.codeHarnessReady ||
      !activeInstance ||
      activeInstance.applicationId !== codeAppManifest.id ||
      activeInstance.state?.harnessEnabled === true
    ) {
      return;
    }
    void client
      .execute({
        type: "set-application-state",
        instanceId: activeInstance.id,
        expectedRevision: activeInstance.revision,
        state: {
          ...activeInstance.state,
          harnessEnabled: true,
        },
      })
      .catch(() => {
        // Non-fatal: keep UI responsive if application revision raced.
      });
  }, [
    codeAppForeground,
    codeWorkspace.codeHarnessReady,
    activeInstance,
    client,
  ]);
  async function handleRetryChannelDelivery(deliveryId: string) {
    if (!activeChannelAccount) return;
    setRetryingDeliveryIds((prev) => new Set(prev).add(deliveryId));
    try {
      const updated = await retryChannelDelivery({
        commandId: crypto.randomUUID(),
        accountId: activeChannelAccount.accountId,
        deliveryId,
      });
      applyChannelDelivery(updated);
    } catch (err) {
      setNotice(
        err instanceof Error && err.message
          ? err.message
          : t("shell.notice.resendFailed"),
      );
    } finally {
      setRetryingDeliveryIds((prev) => {
        const next = new Set(prev);
        next.delete(deliveryId);
        return next;
      });
    }
  }
  function openDeskManagementWithNotice(message?: string) {
    setMobileNavOpen(false);
    const desk = personalSpace("desk");
    navigate("desk");
    if (desk) {
      prefer({
        applications: {
          ...prefs.applications,
          [desk.id]: null,
        },
        scriptLocation: null,
      });
    }
    setManageApplicationsTrigger((n) => n + 1);
    if (message) setNotice(message);
  }
  function activateCodeApplication() {
    setMobileNavOpen(false);
    if (codeAppForeground) return;
    const isActiveProject = (targetId: string | null | undefined) =>
      Boolean(
        targetId &&
          state?.projects.some(
            (p) =>
              p.id === targetId &&
              spaceKind(p) === "project" &&
              projectStatus(p) === "active",
          ),
      );
    let targetProjectId: string | null = null;
    if (
      selectedCodeProjectId &&
      codeWorkspace.pinnedProjectIds.includes(selectedCodeProjectId) &&
      isActiveProject(selectedCodeProjectId)
    ) {
      targetProjectId = selectedCodeProjectId;
    } else {
      const pinned = codeWorkspace.pinnedProjectIds.find((id) =>
        isActiveProject(id),
      );
      if (pinned) {
        targetProjectId = pinned;
      }
    }
    void openCodeWithProject(targetProjectId);
  }
  function activateRunningCognitiveView(
    entry: CognitiveApplicationEntry,
  ): boolean {
    const existing = runningCognitiveViews.find((view) => view.key === entry.key);
    if (!existing || !isCognitivePinOpenable(entry)) return false;
    if (
      prefs.cognitiveLocation?.kind === "view" &&
      sameCognitiveViewSlot(prefs.cognitiveLocation.slot, existing.slot)
    ) {
      return true;
    }
    const targetSpace = state?.projects.find(
      (p) => p.id === existing.slot.projectId && !p.deletedAt && !p.archivedAt,
    );
    if (!targetSpace) return false;
    const isProjectSpace = spaceKind(targetSpace) === "project";
    prefer({
      view: isProjectSpace ? "projects" : "desk",
      ...(isProjectSpace
        ? { projectId: targetSpace.id, projectOpen: true }
        : { projectOpen: false }),
      artifactId: null,
      artifactRevision: null,
      scriptLocation: null,
      cognitiveLocation: { kind: "view", slot: existing.slot },
    });
    return true;
  }
  function openSidebarEntry(entry: ApplicationPresentationEntry) {
    if (entry.key === CODE_SIDEBAR_KEY) {
      activateCodeApplication();
      return;
    }
    setMobileNavOpen(false);
    if (entry.key === COLLABORATORS_SIDEBAR_KEY) {
      setCollaboratorView({ collaboratorId: null, tab: "chat" });
    }
    const coreView = coreSurfaceForKey(entry.key);
    if (coreView) {
      openCoreSurface(coreView);
      return;
    }
    if (entry.kind === "cognitive") {
      if (activateRunningCognitiveView(entry)) return;
      if (isCognitivePinOpenable(entry) && cognitiveChoiceScopeKey !== undefined) {
        requestCognitiveGui(entry, cognitiveChoiceScopeKey);
      } else {
        openDeskManagementWithNotice(
          cognitiveAvailabilityReason(entry) ||
            t("shell.notice.enableAppFirst"),
        );
      }
      return;
    }
    void launchDockApplication(entry.application).catch((error) =>
      setNotice(
        error instanceof Error
          ? error.message
          : t("shell.notice.appOpenFailed"),
      ),
    );
  }
  function toggleSidebarPin(key: string) {
    const next = toggleSidebarApplication(
      prefs.sidebarApplications,
      visibleSidebarCatalogKeys,
      key,
    );
    const adding = !savedSidebarKeys.includes(key) && next.includes(key);
    prefer({
      sidebarApplications: next,
      ...(adding && !prefs.sidebar ? { sidebar: true } : {}),
    });
  }
  function dropSidebarPin(key: string, index: number | null) {
    const insertIndex = index ?? visibleSidebarApps.length;
    const next = placeSidebarApplication(
      prefs.sidebarApplications,
      visibleSidebarCatalogKeys,
      key,
      insertIndex,
    );
    prefer({
      sidebarApplications: next,
      ...(!prefs.sidebar ? { sidebar: true } : {}),
    });
  }
  function reorderSidebarPin(key: string, targetIndex: number) {
    const next = placeSidebarApplication(
      prefs.sidebarApplications,
      visibleSidebarCatalogKeys,
      key,
      targetIndex,
    );
    prefer({ sidebarApplications: next });
  }
  function moveSidebarPin(key: string, delta: -1 | 1) {
    const next = moveSidebarApplication(
      prefs.sidebarApplications,
      visibleSidebarCatalogKeys,
      key,
      delta,
    );
    prefer({ sidebarApplications: next });
  }
  function removeSidebarPin(key: string) {
    const next = removeSidebarApplication(prefs.sidebarApplications, key);
    prefer({ sidebarApplications: next });
  }
  async function uninstallApplication(entry: ApplicationPresentationEntry) {
    if (!isUninstallableApplication(entry)) return;
    if (entry.kind === "ui-only") {
      await client.execute({
        type: "uninstall-application",
        applicationId: entry.application.id,
        applicationVersion: entry.application.version,
      });
    } else if (entry.kind === "cognitive") {
      await client.cognitiveManagement.uninstall({
        commandId: crypto.randomUUID(),
        appId: entry.metadata.appId,
        version: entry.metadata.version,
        expectedDefinitionHash: entry.metadata.definitionHash,
      });
      evictWarmCognitiveEntry(entry.key);
      removeRunningCognitiveView(entry.key);
    } else {
      await closeRunningApplication(entry.key);
    }
    const pinChanges: Partial<Preferences> = {};
    if (entry.kind === "cognitive" && activeCognitiveKey === entry.key) {
      pinChanges.cognitiveLocation = null;
    }
    if (entry.kind === "ui-only" && prefs.applications) {
      const removedInstanceIds = new Set(
        openRunningInstances
          .filter(
            (inst) =>
              inst.applicationId === entry.application.id &&
              inst.applicationVersion === entry.application.version,
          )
          .map((inst) => inst.id),
      );
      if (removedInstanceIds.size > 0) {
        const nextApps = { ...prefs.applications };
        let changed = false;
        for (const [wsId, instId] of Object.entries(nextApps)) {
          if (instId && removedInstanceIds.has(instId)) {
            nextApps[wsId] = null;
            changed = true;
          }
        }
        if (changed) pinChanges.applications = nextApps;
      }
    }
    if (prefs.sidebarApplications?.includes(entry.key)) {
      pinChanges.sidebarApplications = removeSidebarApplication(
        prefs.sidebarApplications,
        entry.key,
      );
    }
    if (prefs.dockApplications?.includes(entry.key)) {
      pinChanges.dockApplications = removeDockApplication(
        prefs.dockApplications,
        entry.key,
      );
    }
    if (entry.kind === "builtin") {
      pinChanges.uninstalledApplications = addUninstalledApplication(
        prefs.uninstalledApplications,
        entry.key,
      );
    }
    if (Object.keys(pinChanges).length > 0) {
      prefer(pinChanges);
    }
    setNotice(
      t("shell.notice.appUninstalled", { title: presentationTitle(entry) }),
    );
  }
  function reinstallBuiltinApplication(entry: ApplicationPresentationEntry) {
    prefer({
      uninstalledApplications: removeUninstalledApplication(
        prefs.uninstalledApplications,
        entry.key,
      ),
    });
    setNotice(
      t("shell.notice.appReinstalled", { title: presentationTitle(entry) }),
    );
  }
  function toggleDockPin(entry: ApplicationPresentationEntry) {
    const key = presentationKey(entry);
    const availableDockKeys = dockCatalogEntries.map(presentationKey);
    const next = effectiveDockKeys.includes(key)
      ? removeDockApplication(effectiveDockKeys, key)
      : placeDockApplication(
          effectiveDockKeys,
          availableDockKeys,
          key,
          availableDockKeys.length,
        );
    prefer({ dockApplications: next });
  }
  function openRunningApplication(entry: ApplicationPresentationEntry) {
    if (entry.key === CODE_SIDEBAR_KEY) {
      activateCodeApplication();
      return;
    }
    setMobileNavOpen(false);
    if (entry.key === COLLABORATORS_SIDEBAR_KEY) {
      setCollaboratorView({ collaboratorId: null, tab: "chat" });
    }
    if (entry.kind === "cognitive") {
      openSidebarEntry(entry);
      return;
    }
    const deskId = personalSpace("desk")?.id;
    const matches = openRunningInstances.filter(
      (i) =>
        i.applicationId === entry.application.id &&
        i.applicationVersion === entry.application.version,
    );
    const existing = deskId
      ? matches.find((i) => i.workspaceId === deskId)
      : (matches.find((i) => i.workspaceId === project?.id) ?? matches[0]);
    const targetSpace = existing
      ? state?.projects.find(
          (p) => p.id === existing.workspaceId && !p.deletedAt && !p.archivedAt,
        )
      : undefined;
    if (existing && targetSpace) {
      const isProjectSpace = spaceKind(targetSpace) === "project";
      prefer({
        view: isProjectSpace ? "projects" : "desk",
        projectId: targetSpace.id,
        projectOpen: isProjectSpace,
        artifactId: null,
        artifactRevision: null,
        scriptLocation: null,
        cognitiveLocation: null,
        readerMode: existing.applicationId === readerApplication.id,
        applications: {
          ...prefs.applications,
          [targetSpace.id]: existing.id,
        },
      });
      return;
    }
    openSidebarEntry(entry);
  }
  const closingRunningRef = useRef(new Set<string>());
  const [closingRunningKeys, setClosingRunningKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  async function closeRunningApplication(key: string) {
    const existingCognitive = runningCognitiveViews.find((v) => v.key === key);
    const isCognitiveKey =
      key.startsWith("cognitive:") ||
      Boolean(existingCognitive) ||
      activeCognitiveKey === key;
    if (closingRunningRef.current.has(key)) return;
    closingRunningRef.current.add(key);
    setClosingRunningKeys(new Set(closingRunningRef.current));
    let settleClose: ((closed: boolean) => void) | undefined;
    let evicted = false;
    try {
      if (isCognitiveKey) {
        const wasForeground = activeCognitiveKey === key;
        const slot: LocalRunningCognitiveViewSlot | null =
          existingCognitive?.slot ??
          (prefs.cognitiveLocation?.kind === "view" &&
          cognitiveEntryKeyForSlot(prefs.cognitiveLocation.slot) === key
            ? prefs.cognitiveLocation.slot
            : cognitiveView.value &&
                `cognitive:${cognitiveView.value.authority.appId}@${cognitiveView.value.authority.version}#${cognitiveView.value.authority.definitionHash}` ===
                  key
              ? {
                  projectId: cognitiveView.value.binding.projectId,
                  appId: cognitiveView.value.authority.appId,
                  version: cognitiveView.value.authority.version,
                  expectedDefinitionHash:
                    cognitiveView.value.authority.definitionHash,
                }
              : null);
        if (slot) {
          const identityGeneration = cognitiveIdentityGeneration;
          const ownerIndex = scopedWarmSlots.findIndex(
            (candidate) => candidate && sameCognitiveViewSlot(candidate.location.slot, slot),
          );
          const source = warmViews[ownerIndex]?.value;
          if (source) {
            const pending = new Promise<boolean>((resolve) => {
              settleClose = (closed) => {
                if (!closed) cognitiveClosures.current.delete(source);
                resolve(closed);
              };
            });
            cognitiveClosures.current.set(source, pending);
          }
          const locateAndClose = async (): Promise<boolean> => {
            const located = parseCognitiveAppViewResponse(
              "locate",
              await applicationCall(
                "cognitive-app-views.locate",
                parseCognitiveAppViewRequest("locate", slot),
                { identityGeneration },
              ),
            );
            const view = located.view;
            if (!view || view.status !== "open" || !view.binding) return true;
            await applicationCall(
              "cognitive-app-views.close",
              parseCognitiveAppViewRequest("close", {
                viewId: view.viewId,
                expectedViewRevision: view.viewRevision,
                expectedBindingRevision: view.binding.bindingRevision,
                commandId: crypto.randomUUID(),
              }),
              { identityGeneration },
            );
            return true;
          };
          try {
            try {
              await locateAndClose();
            } catch (error) {
              if (
                error instanceof ApplicationRequestError &&
                error.code === "conflict"
              ) {
                await locateAndClose();
              } else {
                throw error;
              }
            }
          } catch (error) {
            const ignorable =
              error instanceof ApplicationRequestError &&
              (error.code === "not_found" ||
                error.code === "forbidden" ||
                error.code === "conflict");
            if (!ignorable) {
              setNotice(
                error instanceof Error
                  ? error.message
                  : t("shell.notice.appCloseFailed"),
              );
              return;
            }
          }
        }
        evicted = true;
        evictWarmCognitiveEntry(key);
        removeRunningCognitiveView(key);
        if (wasForeground) {
          const deskId = personalSpace("desk")?.id;
          const activeDeskAppId = deskId ? prefs.applications?.[deskId] : null;
          const hasActiveDeskBuiltin = Boolean(
            deskId &&
              activeDeskAppId &&
              openRunningInstances.some(
                (inst) =>
                  inst.id === activeDeskAppId && inst.workspaceId === deskId,
              ),
          );
          if (
            prefs.view === "desk" &&
            !hasActiveDeskBuiltin &&
            !existingCognitive?.enteredFromDeskLauncher
          ) {
            prefer({
              cognitiveLocation: null,
              view: "dialogue",
              projectOpen: false,
            });
          } else {
            prefer({ cognitiveLocation: null });
          }
        }
        return;
      }
      const matchedEntry = allRunningEntries.find((e) => e.key === key);
      const matches = openRunningInstances.filter((inst) => {
        if (`${inst.applicationId}@${inst.applicationVersion}` === key) return true;
        return (
          matchedEntry?.kind === "cognitive" &&
          inst.applicationId === matchedEntry.metadata.appId &&
          (inst.applicationVersion === matchedEntry.metadata.version ||
            inst.applicationVersion === matchedEntry.metadata.ui?.packageVersion)
        );
      });
      for (const inst of matches) {
        const wsInstances = openRunningInstances.filter(
          (i) => i.workspaceId === inst.workspaceId,
        );
        const isForeground =
          inst.workspaceId === project?.id && applicationWorkspaceOpen;
        const snapshot = {
          workspaceId: inst.workspaceId,
          navigationId: navigationGeneration.current,
          activeId: isForeground ? (prefs.applications?.[inst.workspaceId] ?? null) : null,
          instances: wsInstances,
        };
        try {
          const action = applicationActions.close(inst, snapshot);
          await action.pending;
          action.commit();
          if (!isForeground && prefs.applications?.[inst.workspaceId] === inst.id) {
            const idx = wsInstances.findIndex((i) => i.id === inst.id);
            const next = wsInstances[idx + 1] ?? wsInstances[idx - 1];
            prefer({
              applications: {
                ...prefs.applications,
                [inst.workspaceId]: next?.id ?? null,
              },
            });
          }
        } catch (error) {
          setNotice(
            error instanceof Error
              ? error.message
              : t("shell.notice.appCloseFailed"),
          );
        }
      }
    } finally {
      settleClose?.(evicted);
      closingRunningRef.current.delete(key);
      setClosingRunningKeys(new Set(closingRunningRef.current));
    }
  }
  function pinRunningToSidebar(key: string, targetIndex: number | null) {
    const next = placeSidebarApplication(
      prefs.sidebarApplications,
      visibleSidebarCatalogKeys,
      key,
      targetIndex ?? visibleSidebarApps.length,
    );
    prefer({ sidebarApplications: next });
  }
  const activeRunningKey =
    activeCognitiveKey ??
    (applicationWorkspaceOpen && activeInstance
      ? `${activeInstance.applicationId}@${activeInstance.applicationVersion}`
      : undefined);
  const activeSidebarKey = useMemo(() => {
    if (activeCognitiveKey) {
      return activeCognitiveKey;
    }
    if (applicationWorkspaceOpen && activeInstance) {
      const instanceKey = `${activeInstance.applicationId}@${activeInstance.applicationVersion}`;
      if (visibleSidebarApps.some((entry) => entry.key === instanceKey)) {
        return instanceKey;
      }
    }
    if (prefs.view !== "desk") return coreKeyForView(prefs.view);
    return undefined;
  }, [
    activeCognitiveKey,
    applicationWorkspaceOpen,
    activeInstance,
    visibleSidebarApps,
    prefs.view,
  ]);

  const subjectLogoNode = (
    <SubjectLogo
      presence={presence}
      name={agentName}
      avatarSrc={profile.media.agent?.original}
      avatarPosterSrc={profile.media.agent?.poster}
      avatarAnimated={(profile.snapshot?.agent.avatar.media?.frames ?? 1) > 1}
      allowMotion={prefs.motion !== "reduce"}
      onOpen={(view) => {
        if (mobileNavOpen)
          document
            .querySelector<HTMLButtonElement>(
              '.topbar .mobile-nav-trigger[aria-controls="workspace-sidebar"]',
            )
            ?.focus({ preventScroll: true });
        setMobileNavOpen(false);
        openSubjectFromLogo(view);
      }}
    />
  );
  const globalUtilityTools = (
    <>
      {websiteHomeHref && (
        <a
          href={websiteHomeHref}
          className="icon-button sidebar-home-link"
          aria-label={t("shell.sidebar.home")}
          title={t("shell.sidebar.home")}
        >
          <Home aria-hidden="true" />
        </a>
      )}
      {!websiteHomeHref && showDesktopCloudEntry && (
        <DesktopCloudMenu
          state={cloudState}
          onOpenSettings={() => {
            openSettingsSection("cloud");
          }}
          onOpenLocalUpload={() => {
            setMobileNavOpen(false);
            setLocalUploadOpen(true);
          }}
          onHide={() => setShowDesktopCloudEntry(false)}
        />
      )}
      {desktopUpdateState?.status === "ready" && (
        <Button
          type="button"
          size="sm"
          className="h-7 gap-1 rounded-full px-2.5 text-xs"
          aria-label={t("shell.updater.readyAria", {
            version:
              desktopUpdateState.availableVersion ||
              desktopUpdateState.releaseName ||
              "",
          })}
          onClick={() => {
            openSettingsSection("system");
          }}
        >
          <Download size={12} aria-hidden="true" />
          <span>
            {t("shell.updater.readyBadge", {
              version:
                desktopUpdateState.availableVersion ||
                desktopUpdateState.releaseName ||
                "",
            })}
          </span>
        </Button>
      )}
      <WebCloudAgentMenu
        enabled={Boolean(client.boot?.capabilities.cloudWorkspaceProjection)}
        onOpenSettings={() => {
          openSettingsSection("cloud");
        }}
      />
      <AppearanceMenu
        prefs={prefs}
        onPreference={prefer}
        onSettings={() => {
          openSettingsSection("appearance");
        }}
      />
      <Notifications
        client={client}
        onOpen={(id) => {
          setMobileNavOpen(false);
          const knownNonTask =
            state?.artifacts.some(
              (a) => a.id === id && a.content.kind !== "task",
            ) ||
            client.contentCatalog.some(
              (entry) => entry.id === id && entry.kind !== "task",
            );
          if (knownNonTask) {
            void openUser(id);
            return;
          }
          setSelectedInboxTask((prev) => ({ id, seq: (prev?.seq ?? 0) + 1 }));
          const currentTaskList = taskListOptions(prefs.taskList);
          if (
            currentTaskList.focus !== "overview" ||
            currentTaskList.status !== "open" ||
            currentTaskList.query ||
            currentTaskList.projectId
          ) {
            prefer({
              taskList: {
                ...currentTaskList,
                focus: "overview",
                owner: "all",
                status: "open",
                query: "",
                projectId: "",
              },
            });
          }
          navigate("inbox");
        }}
        onSettings={() => {
          openSettingsSection("notifications");
        }}
        open={notificationsOpen}
        onOpenChange={setNotificationsOpen}
        onUnreadChange={setUnreadNotifications}
      />
    </>
  );
  const searchTriggerButton = (
    <Button
      unstyled
      className="icon-button sidebar-search"
      onClick={() => {
        setMobileNavOpen(false);
        setSearchOpen(true);
      }}
      aria-label={t("shell.sidebar.search")}
      title={t("shell.sidebar.searchTitle", { shortcut: mac ? "⌘K" : "Ctrl+K" })}
    >
      <Search />
    </Button>
  );
  const applicationCompose = createApplicationComposePreparation({
    render: {
      state,
      project,
      draft,
      contextKey,
      conversationId,
      defaultConversation,
      sending,
      emptyDraft,
    },
    client,
    setDraft,
    writeDrafts,
    flushSync,
    currentContext,
    dictationControls,
    prefer,
    showInput,
  });
  const projectTitles = new Map(
    state.projects
      .filter((item) => spaceKind(item) === "project")
      .map((item) => [item.id, item.title]),
  );
  const builtinApplications = createBuiltinApplicationAdapters({
    conversationId,
    codeStream: {
      onOpenQuote: (quote) => void openTextQuote(quote),
      projectId: conversationProjectId,
      inputs: displayedInputs,
      messages: replies,
      loading: loadingConversationHistory,
      followSignal: revealNonces[conversationId] ?? 0,
    },
    codeWorkspace,
    onCodeSupplement: client.boot!.capabilities.directedInput
      ? (target) => void supplementOrReply(target)
      : undefined,
    onOpenTerminal: openTerminalApplication,
    client,
    onNativeDialog: setNativeExportDialog,
    onInput: showInput,
    onBrowserPage: setBrowserPage,
    onTerminalContext: setTerminalContext,
    scriptLocation: deliveredScript
      ? (prefs.scriptLocation ?? undefined)
      : undefined,
    globalLibrary: prefs.view !== "projects",
    projectTitles,
    onOpenScript: (id, itemId) =>
      void openScriptLocation(
        {
          productionId: id,
          ...(itemId ? { itemId } : {}),
        },
        renderNavigation,
      ),
    onScriptLibrary: () => void openScriptLibrary(),
    onScriptNavigate: (productionId, itemId, view) => {
      if (prefs.scriptLocation)
        prefer({
          scriptLocation: {
            productionId,
            ...(itemId ? { itemId } : {}),
            view,
            requestId: crypto.randomUUID(),
          },
        });
    },
    readingTarget: prefs.readingTarget,
    readingRevision: prefs.artifactRevision,
    onReadingOpen: openReading,
    onReadingCompose: composeReading,
    onReadingContext: readingContextChanged,
    onReadingLibrary: () => void readingLibrary(),
    onReadingJump: (target) =>
      void openUser(
        target.artifactId,
        target.revision,
        undefined,
        target.location,
      ),
    onReadingTargetConsumed: readingTargetConsumed,
    writingTarget,
    onWritingTargetConsumed: writingTargetConsumed,
    onWritingOpenInLibrary: (id) => void openUser(id),
    onWritingOpenReader: (id) => void openReading(id),
    onComposeIntent: composeIntent,
    onCompose: applicationCompose,
    onOpen: open,
    collaboratorId: collaboratorView.collaboratorId,
    collaboratorTab: collaboratorView.tab,
    collaboratorCreateTrigger: collaboratorCreateNonce,
    agentName,
    onSelectCollaborator: (id, tab) =>
      setCollaboratorView((prev) => ({
        collaboratorId: id,
        tab: resolveNextCollaboratorTab({
          nextCollaboratorId: id,
          currentCollaboratorId: prev.collaboratorId,
          currentTab: prev.tab,
          explicitTab: tab,
        }),
      })),
    onChangeCollaboratorTab: (tab) =>
      setCollaboratorView((prev) => ({ ...prev, tab })),
    onLocalToolsCountChange: setDiscoverableToolsCount,
    onOpenCollaboratorConversation: openCollaboratorConversation,
    onOpenTask: (taskId) => void open(taskId),
    onOpenTasks: () => openCoreSurface("inbox"),
    onNotice: setNotice,
    onAssociateProject: (req) =>
      requestProjectAssociation({ appId: "morphz.script-studio", ...req }),
  });
  if (deferWorkspaceMount) {
    return (
      <div
        className="app"
        data-accent={prefs.accent}
        data-appearance={prefs.appearance}
        data-ambient-backdrop={ambientBackdropMode}
        data-ambient-theme={ambientBackdropTheme}
        data-ambient-software={ambientSoftware ? "true" : undefined}
        data-text-size={prefs.textSize}
        data-desktop={
          /Electron\//.test(navigator.userAgent) && mac ? "mac" : undefined
        }
        data-splash-deferred="true"
        aria-hidden="true"
      />
    );
  }
  return createElement(
    TextQuoteProvider,
    {
      sendShortcut: prefs.sendShortcut,
      sendBindings: prefs.sendBindings,
      sendDisabled: Boolean(sendDisabled),
      sendDisabledReason,
      hasExtraDraft:
        draft.textQuotes.length > 1 ||
        Boolean(draft.body.trim()) ||
        Boolean(draft.attachments?.length) ||
        Boolean(draft.browserFiles?.length) ||
        Boolean(draft.browserWorkspace) ||
        Boolean(draft.executionFiles?.length) ||
        Boolean(currentLibraryRefs.length),
      onDiscuss: commentDiscussions.open,
      discussionDisabled: !commentDiscussions.enabled,
      discussionPanel: (
        <>
          <CommentDiscussionMarks owner={commentDiscussions.marks} />
          <CommentDiscussionPanel
            controller={commentDiscussions.controller}
            unread={commentDiscussions.unread}
            onRead={commentDiscussions.markRead}
            sendShortcut={prefs.sendShortcut}
            point={commentDiscussions.point}
            onOpen={(quote) => void openTextQuote(quote)}
            renderMarkdown={(text, streaming) => (
              <SafeMarkdown
                state={state!}
                onOpen={openUser}
                streaming={streaming}
              >
                {text}
              </SafeMarkdown>
            )}
          />
        </>
      ),
      quotes: draft.textQuotes,
      scope: conversationId,
      reveal: quoteReveal,
      disabled:
        sending ||
        !!draft.pendingSupplement ||
        !!selectedConversation?.archivedAt,
      onChange: changeTextQuotes,
      onEngage: keepExchangeOpen,
      onFocusComposer: focusCommentComposer,
      onOpen: (quote) => void openTextQuote(quote),
      onNotice: setNotice,
      onSubmit: (mode) => {
        if (!sendDisabled)
          void sendWithStagedDraft(draft.annotation === true, mode, {
            preserveReadingPosition: true,
          });
      },
    },
    <MonitorSource scopeKey={JSON.stringify([client.boot?.centerId, client.boot?.principalId])} projectId={project.id} showPanel={() => selectSubjectView("monitor")}>
    <ResourceActionsProvider
      open={openResourceReference}
      source={openObjectSource}
      notify={setNotice}
      openLocalDocument={openLocalDocumentLink}
    >
    <div
      className={
        "app " +
        (!collaborationVisible ? "without-collaboration" : "") +
        (compact && mobileCollaboration ? " mobile-collaboration" : "") +
        (!sidebarVisible || !prefs.sidebar ? " sidebar-hidden" : "") +
        (!sidebarVisible ? " sidebar-empty" : "") +
        (sidebarVisible && prefs.sidebar && leftSidebar.compact
          ? " sidebar-compact"
          : "") +
        (immersiveApplication ? " application-immersive" : "") +
        (isBrowserWorkspace ? " application-browser-workspace" : "")
      }
      data-accent={prefs.accent}
      style={{ "--sidebar-width": `${leftSidebar.width}px` } as CSSProperties}
      data-appearance={prefs.appearance}
      data-ambient-backdrop={ambientBackdropMode}
      data-ambient-theme={ambientBackdropTheme}
      data-ambient-software={ambientSoftware ? "true" : undefined}
      data-mobile-nav-open={mobileNavOpen ? "true" : undefined}
      data-text-size={prefs.textSize}
      data-desktop={
        /Electron\//.test(navigator.userAgent) && mac ? "mac" : undefined
      }
    >
    <RoutineProvider
      client={client}
      openApp={() =>
        void launchDockApplication(routineApplication).catch((error) =>
          setNotice(String(error)),
        )
      }
      onDiscuss={(text) => {
        const targetDialogueId = dialogueSpace?.id;
        if (targetDialogueId) {
          const targetContextKey = `${targetDialogueId}:${targetDialogueId}:dialogue`;
          updateDraft(targetContextKey, (old) => ({
            ...old,
            body: [old.body.trim(), text].filter(Boolean).join("\n\n"),
          }));
          openCoreSurface("dialogue");
          showInput();
        } else {
          applicationCompose(text);
        }
      }}
      onOpenDocument={(id) => open(id)}
    >
      {sidebarVisible && mobileNavOpen && (
        <div
          className="mobile-sidebar-backdrop"
          aria-hidden="true"
          onClick={() => setMobileNavOpen(false)}
        />
      )}
      {sidebarVisible && (
        <>
          <aside
            className="sidebar"
            id="workspace-sidebar"
            aria-label={t("shell.sidebar.navLabel")}
          >
            <div className="sidebar-header">
              {subjectLogoNode}
              <div className="sidebar-tools">
                {searchTriggerButton}
                {globalUtilityTools}
                <ProfileMenu {...profileMenu} compact />
                <Button
                  variant="ghost"
                  size="icon"
                  className="mobile-sidebar-close"
                  aria-label={t("shell.sidebar.closeNavMenu")}
                  onClick={() => setMobileNavOpen(false)}
                >
                  <X aria-hidden="true" />
                </Button>
              </div>
            </div>
            <div className="sidebar-navigation">
              <PinnedSidebarNav
                entries={visibleSidebarApps}
                compact={leftSidebar.compact && !mobileNavOpen}
                mobile={leftSidebar.mobile}
                activeKey={activeSidebarKey}
                inboxCount={inboxCount}
                dockPinnedKeys={effectiveDockKeys}
                expandedApps={prefs.sidebarExpandedApps}
                externalDrop={sidebarDragState}
                navRef={sidebarNavRef}
                onOpenEntry={openSidebarEntry}
                onToggleExpanded={(key) =>
                  prefer({
                    sidebarExpandedApps: toggleSidebarAppExpanded(
                      prefs.sidebarExpandedApps,
                      key,
                    ),
                  })
                }
                onPrimaryAction={(key, actionId) => {
                  if (key === DIALOGUE_SIDEBAR_KEY && actionId === "add-channel") {
                    setMobileNavOpen(false);
                    setChannelOnboarding({});
                    return;
                  }
                  if (
                    key === COLLABORATORS_SIDEBAR_KEY &&
                    actionId === "add-collaborator"
                  ) {
                    openCollaboratorsCreate();
                    return;
                  }
                  if (key === PROJECTS_SIDEBAR_KEY && actionId === "create-project") {
                    setMobileNavOpen(false);
                    setCreatingProject(true);
                    return;
                  }
                  if (key === CODE_SIDEBAR_KEY && actionId === "add-code-project") {
                    setMobileNavOpen(false);
                    codeWorkspace.openAddProjectDialog("create");
                  }
                }}
                onReorder={reorderSidebarPin}
                onMove={moveSidebarPin}
                onRemove={removeSidebarPin}
                onToggleDock={toggleDockPin}
                runningEntries={sidebarUnpinnedRunningEntries}
                runningKeys={allRunningKeys}
                closingKeys={closingRunningKeys}
                activeRunningKey={activeRunningKey}
                onOpenRunning={openRunningApplication}
                onCloseRunning={(key) => void closeRunningApplication(key)}
                onPinRunning={pinRunningToSidebar}
                renderChildren={(key) => {
                  if (!prefs.sidebar && !mobileNavOpen) {
                    return null;
                  }
                  if (key === DIALOGUE_SIDEBAR_KEY) {
                    return (
                      <DialogueChannelList
                        revision={channelListRevision}
                        selectedConversationId={selectedDialogueChannelId}
                        onSelectChannel={openChannelConversation}
                        onAddChannel={() => {
                          setMobileNavOpen(false);
                          setChannelOnboarding({});
                        }}
                        onAccountUpdated={(updated) => {
                          if (
                            activeChannelAccount?.accountId ===
                            updated.accountId
                          ) {
                            applyActiveChannelAccount(updated);
                          }
                        }}
                      />
                    );
                  }
                  if (key === COLLABORATORS_SIDEBAR_KEY) {
                    const collabsAppSelected =
                      applicationWorkspaceOpen &&
                      !cognitiveRequested &&
                      !artifact &&
                      creating !== "document" &&
                      activeInstance?.applicationId === collaboratorsApplication.id;
                    return (
                      <CollaboratorsSidebarList
                        collaborators={client.collaborators}
                        selectedCollaboratorId={
                          collabsAppSelected
                            ? collaboratorView.collaboratorId
                            : null
                        }
                        discoverableCount={discoverableToolsCount}
                        onSelectCollaborator={(collab) =>
                          openCollaboratorInWorkspace(
                            collab.id,
                            collabsAppSelected ? undefined : "chat",
                          )
                        }
                        onOpenDiscovery={openCollaboratorsOverview}
                        onAddCollaborator={openCollaboratorsCreate}
                      />
                    );
                  }
                  if (key === CODE_SIDEBAR_KEY) {
                    return (
                      <CodeSidebarList
                        controller={codeWorkspace}
                        codeAppSelected={codeAppForeground}
                        client={client}
                        selectedConversationId={conversationId}
                        startedIds={startedConversations}
                        conversationDrafts={conversationDrafts}
                        discardedDrafts={discardedDrafts}
                        hasConversationDraft={hasConversationDraft}
                        defaultDialogueId={personalSpace("dialogue")?.id}
                        teamAuthentication={
                          client.boot!.capabilities.teamAuthentication
                        }
                        availableProjects={codeAvailableProjects}
                        onSelectWorkspace={(grantId) => {
                          setMobileNavOpen(false);
                          if (grantId) codeWorkspace.selectGrant(grantId);
                        }}
                        onOpenProject={(pId) => {
                          setMobileNavOpen(false);
                          void openCodeWithProject(pId);
                        }}
                        onSelectConversation={(pId, convId) => {
                          setMobileNavOpen(false);
                          void openCodeWithProject(pId, convId);
                        }}
                        onCreateConversation={async (pId, title) => {
                          setMobileNavOpen(false);
                          const pending = draftCommands.createConversation(
                            pId,
                            title,
                          );
                          await openCodeWithProject(pId, pending.id);
                          requestConversationFocus(
                            pending.id,
                            navigationGeneration.current,
                          );
                        }}
                        onManageProject={manageProject}
                        onDiscardDraft={(id) => {
                          if (sendPending.current) {
                            setNotice(t("shell.notice.waitSubmission"));
                            return;
                          }
                          draftCommands.discardConversation(
                            id,
                            () => state?.conversations.find((c) => c.id === id),
                            (conv) => {
                              if (conversationId === id) {
                                void openCodeWithProject(conv.projectId);
                              }
                            },
                          );
                        }}
                        onRestoreDraft={(id) => {
                          draftCommands.restoreConversation(
                            id,
                            hasConversationDraft,
                            (conv) => {
                              void openCodeWithProject(conv.projectId, id);
                            },
                          );
                        }}
                      />
                    );
                  }
                  if (key !== PROJECTS_SIDEBAR_KEY) {
                    return null;
                  }
                  return (
                    <div className="sidebar-project-list">
                      {state.projects
                        .filter(
                          (p) =>
                            spaceKind(p) === "project" &&
                            projectStatus(p) === "active",
                        )
                        .sort(
                          (a, b) =>
                            projectActivityAt(b).localeCompare(
                              projectActivityAt(a),
                            ) || compareLocaleStrings(a.title, b.title),
                        )
                        .map((p) => (
                          <ProjectConversations
                            key={p.id}
                            client={client}
                            projectId={p.id}
                            title={p.title}
                            active={
                              prefs.view === "projects" &&
                              prefs.projectOpen &&
                              navigationProject?.id === p.id
                            }
                            selectedId={conversationId}
                            startedIds={startedConversations}
                            drafts={[
                              ...state.conversations.filter(
                                (c) =>
                                  c.projectId === p.id &&
                                  c.id !== p.id &&
                                  !startedConversations.has(c.id) &&
                                  hasConversationDraft(c.id),
                              ),
                              ...Object.values(conversationDrafts).filter(
                                (c) =>
                                  c.projectId === p.id &&
                                  !startedConversations.has(c.id) &&
                                  hasConversationDraft(c.id),
                              ),
                            ]}
                            defaultConversationId={
                              sharedDefault ? defaultConversation! : p.id
                            }
                            onOpen={() => {
                              setMobileNavOpen(false);
                              openProject(p.id);
                            }}
                            onSelect={(id) => {
                              setMobileNavOpen(false);
                              selectConversation(p.id, id);
                            }}
                            onCreate={(title) => {
                              setMobileNavOpen(false);
                              return createProjectConversation(p.id, title);
                            }}
                            onManage={manageProject}
                            onDiscardDraft={discardConversationDraft}
                            discardedDrafts={Object.values(discardedDrafts)
                              .filter((d) => d.conversation.projectId === p.id)
                              .map((d) => d.conversation)}
                            onRestoreDraft={restoreConversationDraft}
                          />
                        ))}
                      {state.projects.some(
                        (p) => p.deletedAt || p.archivedAt,
                      ) && (
                        <Button
                          unstyled
                          className="project-archive-directory"
                          onClick={() => {
                            setMobileNavOpen(false);
                            writeLocal("project-directory", {
                              query: "",
                              sort: "recent",
                              status: state.projects.some(
                                (p) => p.archivedAt && !p.deletedAt,
                              )
                                ? "archived"
                                : "deleted",
                            });
                            setProjectDirectoryVersion((v) => v + 1);
                            navigate("projects");
                          }}
                        >
                          {t("shell.sidebar.archivedOrDeleted")}
                        </Button>
                      )}
                    </div>
                  );
                }}
              />
            </div>
            <div className="sidebar-bottom">
              <ProfileMenu
                {...profileMenu}
                placement={leftSidebar.compact ? "right" : "vertical"}
              />
            </div>
          </aside>
          {prefs.sidebar && !leftSidebar.mobile && !immersiveApplication && (
            <SidebarResizeHandle
              preference={leftSidebarPreference}
              scope={navigationProject?.id ?? prefs.view}
              onCommit={prefer}
            />
          )}
        </>
      )}
      {(!sidebarVisible || !prefs.sidebar) &&
        !leftSidebar.mobile &&
        sidebarDragState?.active && (
          <div
            className="sidebar-ghost-dropzone"
            data-over={sidebarDragState.over ? "true" : undefined}
            aria-hidden="true"
          >
            <PanelLeft
              className="sidebar-ghost-dropzone-icon"
              aria-hidden="true"
            />
            <span>
              {sidebarDragState.over
                ? t("shell.sidebar.releaseToPin")
                : t("shell.sidebar.dragToPin")}
            </span>
          </div>
        )}
      <div
        className="workspace"
        ref={inspectorWorkspace}
        data-inspector-mode={inspectorOpen ? rightInspector.mode : undefined}
        data-inspector-width={inspectorOpen ? rightInspector.width : undefined}
        style={
          {
            "--inspector-width": `${rightInspector.width}px`,
          } as CSSProperties
        }
      >
        {sidebarVisible &&
          applicationWorkspaceOpen &&
          activeInstance?.applicationId === browserApplication.id && (
            <SidebarToggle
              className="browser-sidebar-toggle"
              side="left"
              expanded={prefs.sidebar}
              controls="workspace-sidebar"
              title={
                prefs.sidebar
                  ? t("shell.sidebar.hideHint")
                  : t("shell.sidebar.showHint")
              }
              onClick={() => {
                prefer({ sidebar: !prefs.sidebar });
              }}
              onContextMenu={(event) => {
                event.preventDefault();
                openSidebarModeMenu({
                  x: event.clientX,
                  y: event.clientY,
                  target: event.currentTarget,
                });
              }}
              onKeyDown={(event) => {
                if (
                  event.key === "ContextMenu" ||
                  (event.key === "F10" && event.shiftKey)
                ) {
                  event.preventDefault();
                  const rect = event.currentTarget.getBoundingClientRect();
                  openSidebarModeMenu({
                    x: rect.left,
                    y: rect.bottom + 4,
                    target: event.currentTarget,
                  });
                }
              }}
            />
          )}
        <div className="workspace-canvas">
          <WorkspaceTopbar
            showSidebarToggle={sidebarVisible}
            leadingChrome={
              !sidebarVisible ||
              (!prefs.sidebar &&
                (!dialogueCanvas ||
                  applicationWorkspaceOpen ||
                  !!artifact ||
                  !!activeLocalDocument ||
                  !!cognitiveView.requested)) ? (
                <>
                  {!sidebarVisible && subjectLogoNode}
                  {(!dialogueCanvas ||
                    applicationWorkspaceOpen ||
                    !!artifact ||
                    !!activeLocalDocument ||
                    !!cognitiveView.requested) && (
                    <Button
                      unstyled
                      className="topbar-return-dialogue"
                      aria-label={t("shell.sidebar.returnToDialogue")}
                      onClick={() => openCoreSurface("dialogue")}
                    >
                      {t("shell.view.dialogue")}
                    </Button>
                  )}
                </>
              ) : undefined
            }
            trailingChrome={
              !sidebarVisible ? (
                <>
                  <div className="sidebar-tools">{globalUtilityTools}</div>
                  <ProfileMenu {...profileMenu} compact placement="vertical" />
                </>
              ) : undefined
            }
          view={{
            applicationWorkspaceOpen,
            view: prefs.view,
            viewLabel: standaloneCognitiveAppOpen
              ? (cognitiveView.value?.manifest.title ?? t("shell.scope.appView"))
              : labels[prefs.view],
            projectTitle: project.title,
            projectOpen: prefs.projectOpen,
            artifact: artifact
              ? { title: artifact.title, kind: artifact.content.kind }
              : null,
            cognitiveTitle: cognitive.requested
              ? (cognitive.value?.original.title ?? t("shell.scope.original"))
              : cognitiveView.requested && !standaloneCognitiveAppOpen
                ? (cognitiveView.value?.manifest.title ??
                  t("shell.scope.appView"))
                : undefined,
            localDocumentTitle: activeLocalDocument
              ? (activeLocalDocument.title ??
                activeLocalDocument.path
                  .split(/[\\/]/)
                  .filter(Boolean)
                  .at(-1) ??
                activeLocalDocument.path)
              : undefined,
            openingObject,
            creating,
          }}
          loading={isOpening || cognitive.blocked || cognitiveView.blocked}
          history={{
            index: trail.current.index,
            length: trail.current.places.length,
          }}
          sidebarExpanded={prefs.sidebar}
          mobileMenuOpen={mobileNavOpen}
          mobileMenuBadge={inboxCount > 0 || unreadNotifications > 0}
          slots={{
            application: setToolbarTarget,
            page: setPageToolbarTarget,
            detail: setDetailToolbarTarget,
            conversation: setConversationSearchTarget,
          }}
          projectControls={
            prefs.view === "projects" &&
            prefs.projectOpen &&
            spaceKind(project) === "project" ? (
              <ProjectMenu project={project} onAction={manageProject} />
            ) : null
          }
          dialogueControls={
            dialogueCanvas &&
            conversationVisible &&
            !activeChannelAccount ? (
              <DialogueChannelSwitcher
                revision={channelListRevision}
                mainProjectId={dialogueSpace?.id}
                selectedConversationId={selectedDialogueChannelId}
                onSelectMain={() => openCoreSurface("dialogue")}
                onSelectChannel={openChannelConversation}
                onAddChannel={() => setChannelOnboarding({})}
              />
            ) : null
          }
          channelControls={
            dialogueCanvas &&
            activeChannelAccount &&
            conversationVisible ? (
              <ChannelThreadBanner
                account={activeChannelAccount}
                revision={channelListRevision}
                onSelectMain={() => openCoreSurface("dialogue")}
                onSelectChannel={openChannelConversation}
                onAddChannel={() => setChannelOnboarding({})}
                onUpdated={(updated) => {
                  applyActiveChannelAccount(updated);
                  setChannelListVersion((v) => v + 1);
                }}
                onRemoved={() => {
                  applyActiveChannelAccount(null);
                  setChannelListVersion((v) => v + 1);
                  if (dialogueSpace) {
                    prefer({
                      selectedConversations: {
                        ...prefs.selectedConversations,
                        [dialogueSpace.id]: dialogueSpace.id,
                      },
                    });
                  }
                }}
                onClaimOrRebind={(account) => setChannelOnboarding({ account })}
                onOpenSettings={() => setSettingsSection("channels")}
                onError={(msg) => setNotice(msg)}
              />
            ) : null
          }
          onToggleSidebar={() => prefer({ sidebar: !prefs.sidebar })}
          onSidebarToggleContextMenu={openSidebarModeMenu}
          onToggleMobileMenu={() => setMobileNavOpen((prev) => !prev)}
          onTravel={travel}
          onNavigateView={() => {
            if (creating === "document") {
              setCreating(null);
            } else if (activeLocalDocument) {
              prefer({ localDocument: null });
            } else if (prefs.view === "dialogue" && activeChannelAccount) {
              openCoreSurface("dialogue");
            } else {
              navigate(prefs.view);
            }
          }}
          onOpenProject={() => openProject(project.id)}
          />
          <div
            className="workspace-body"
            data-execution-open={!!executions || !!subjectView || undefined}
            data-understanding-open={understandingOpen || undefined}
          >
          <div
            className="primary-panel"
            data-interaction={historyVisible ? "history" : interaction}
            data-input-pinned={inputPinned || undefined}
            data-dialogue-canvas={dialogueCanvas || undefined}
            data-exchange-orb={workSurface.defaultExchangeCollapsed ? "true" : undefined}
          >
            {readAloud && (
              <Suspense fallback={null}>
                <ReadAloudDialog
                  key={`${readAloud.scope.artifactId}:${readAloud.scope.revision}:${readAloud.requestId}`}
                  client={client}
                  scope={readAloud.scope}
                  title={readAloud.title}
                  source={readAloud.text}
                  detached={
                    applicationWorkspaceOpen ||
                    cognitiveView.requested ||
                    !!activeLocalDocument ||
                    !artifact ||
                    artifact.id !== readAloud.scope.artifactId
                  }
                  onOpenSource={() => {
                    void openUser(
                      readAloud.scope.artifactId,
                      readAloud.scope.revision,
                    );
                  }}
                  onClose={() => setReadAloud(null)}
                />
              </Suspense>
            )}
            <main
              ref={main}
              className={
                (cognitiveView.requested ||
                  applicationWorkspaceOpen ||
                  !!activeLocalDocument ||
                  (artifact &&
                    (prefs.readerMode ||
                      artifact.content.kind === "publication")) ||
                  (prefs.view === "content" && !artifact)) &&
                creating !== "document"
                  ? "application-canvas"
                  : undefined
              }
              aria-label={t("shell.sidebar.mainRegion")}
              {...(!cognitiveRequested
                ? quoteSource({
                    kind: "surface",
                    projectId: project.id,
                    title: activeInstance
                      ? applicationFor(
                          state,
                          activeInstance.applicationId,
                          activeInstance.applicationVersion,
                        ).title
                      : labels[prefs.view],
                    ...(activeInstance
                      ? { applicationInstanceId: activeInstance.id }
                      : {}),
                  })
                : {})}
              hidden={historyVisible}
            >
              {creating === "document" && (
                <Suspense fallback={null}>
                  <CreateDialog
                    key={project.id}
                    kind="document"
                    toolbarTarget={detailToolbarTarget}
                    projectId={project.id}
                    projects={state.projects}
                    client={client}
                    onClose={() => setCreating(null)}
                    onCreated={(id, _kind, targetProjectId) => {
                      setCreating(null);
                      void openObject(targetProjectId ?? project.id, id);
                    }}
                  />
                </Suspense>
              )}
              <div className="object-surface" hidden={creating === "document"}>
                {isOpening && showOpeningSheet && (
                  <div
                    className="workspace-opening-sheet"
                    role="status"
                    aria-live="polite"
                  >
                    <Loader2
                      className="w-4 h-4 animate-spin shrink-0"
                      aria-hidden="true"
                    />
                    <span className="workspace-opening-sheet-label">
                      {t("shell.sidebar.openingItem", {
                        title:
                          openingHint?.title ??
                          t("shell.sidebar.openingFallbackTitle"),
                      })}
                    </span>
                    <Button
                      variant="ghost"
                      size="xs"
                      onClick={() => setShowOpeningSheet(false)}
                    >
                      {t("shell.sidebar.dismissHint")}
                    </Button>
                  </div>
                )}
                {scopedWarmSlots.map((slot, idx) => {
                  if (!slot) return null;
                  const view = warmViews[idx]!;
                  const isForeground =
                    idx === activeWarmSlotIndex &&
                    prefs.cognitiveLocation?.kind === "view";
                  const slotMountKey = JSON.stringify([
                    client.boot!.centerId,
                    client.boot!.principalId,
                    client.boot!.csrfToken,
                    slot.id,
                    slot.epoch,
                    slot.key,
                  ]);
                  return (
                    <div
                      key={slot.id}
                      className="cognitive-warm-pane"
                      hidden={!isForeground}
                    >
                      <Suspense fallback={null}>
                        <CognitiveDocumentView
                          source={view.value}
                          mountKey={slotMountKey}
                          status={view.status}
                          message={view.message}
                          current={slotCurrentFns[idx]!}
                          routerPorts={slotRouterPortsList[idx]!}
                          presentation={{
                            theme: cognitivePresentationTheme,
                            presentation: {
                              mode: "workspace",
                              returnControl: null,
                            },
                            active:
                              isForeground &&
                              !historyVisible &&
                              creating !== "document",
                          }}
                          onRetry={view.reload}
                          onClose={() => {
                            const entryKey = cognitiveEntryKeyForSlot(
                              slot.location.slot,
                            );
                            void closeRunningApplication(entryKey);
                          }}
                          toolbarTarget={
                            isForeground
                              ? standaloneCognitiveAppOpen
                                ? pageToolbarTarget
                                : detailToolbarTarget
                              : null
                          }
                          invalidationRevision={
                            client.workspaceChangeRevision +
                            (client.domainChangeRevisions?.channels ?? 0)
                          }
                          conversationInvalidationRevision={
                            commentDiscussions.controller.version +
                            commentDiscussions.unread.size
                          }
                          onSurfaceContextChange={(ctx) =>
                            setWarmSurfaceContexts((prev) =>
                              prev[slot.id] === ctx
                                ? prev
                                : { ...prev, [slot.id]: ctx },
                            )
                          }
                          onInspectorPanelChange={(panel) =>
                            setWarmInspectorPanels((prev) =>
                              prev[slot.id] === panel
                                ? prev
                                : { ...prev, [slot.id]: panel },
                            )
                          }
                          inspectorActionRef={slotInspectorActionRefs[idx]!}
                        />
                      </Suspense>
                    </div>
                  );
                })}
                <ApplicationHost
                  toolbarTarget={toolbarTarget}
                  manageTrigger={manageApplicationsTrigger}
                  onManageTriggered={acknowledgeManageApplications}
                  projectChrome={
                    prefs.view === "projects" &&
                    prefs.projectOpen &&
                    spaceKind(project) === "project"
                  }
                  projectControls={
                    prefs.view === "projects" &&
                    prefs.projectOpen &&
                    spaceKind(project) === "project" ? (
                      <ProjectMenu project={project} onAction={manageProject} />
                    ) : undefined
                  }
                  client={client}
                  foreground={surfaceForeground}
                  activeAppTitleClickable={
                    applicationWorkspaceOpen &&
                    !cognitiveRequested &&
                    !artifact &&
                    creating !== "document" &&
                    activeInstance?.applicationId === collaboratorsApplication.id &&
                    collaboratorView.collaboratorId !== null
                  }
                  onActiveAppTitleClick={() =>
                    setCollaboratorView({ collaboratorId: null, tab: "chat" })
                  }
                  workspaceId={project.id}
                  activeId={activeId}
                  recentContentVisits={recentContentVisits}
                  enabled={applicationWorkspaceOpen && !cognitiveRequested}
                  navigationId={navigationGeneration.current}
                  applicationActions={applicationActions}
                  onOpen={open}
                  onNotice={setNotice}
                  onCompose={applicationCompose}
                  renderBuiltin={builtinApplications.renderBuiltin}
                  onOpenRecent={builtinApplications.openRecentContent}
                  onReturnDialogue={() => openCoreSurface("dialogue")}
                  applicationDirectory={visibleApplicationDirectory}
                  cognitiveChoiceScopeKey={cognitiveChoiceScopeKey}
                  onChooseCognitiveApplication={
                    requestCognitiveApplicationChoice
                  }
                  onOpenCognitiveApplication={requestCognitiveGui}
                  onOpenCoreSurface={openCoreSurface}
                  sidebarPinnedKeys={savedSidebarKeys}
                  dockPinnedKeys={effectiveDockKeys}
                  onToggleSidebarPin={toggleSidebarPin}
                  onDropSidebar={dropSidebarPin}
                  sidebarDropTargetRef={sidebarNavRef}
                  onSidebarDragState={setSidebarDragState}
                  selectedCognitiveKey={cognitiveInputEntry?.key}
                  onToggleDockPin={toggleDockPin}
                  reinstallableApplications={reinstallableBuiltinEntries}
                  onUninstallApplication={uninstallApplication}
                  onReinstallApplication={reinstallBuiltinApplication}
                  renderProjectHub={({ recent }) => (
                    <Suspense fallback={null}>
                      <ProjectHub
                        client={client}
                        project={project}
                        state={state}
                        recent={recent}
                        recentLocal={recentContentVisits.filter(
                          (item): item is Extract<typeof item, { kind: "local-file" }> =>
                            item.kind === "local-file",
                        )}
                        openingItemId={isOpening ? (openingHint?.id ?? null) : null}
                        onOpeningHint={beginOpeningHint}
                        taskOptions={taskListOptions(prefs.taskList)}
                        onTaskOptions={(taskList) => prefer({ taskList })}
                        onOpenRecent={builtinApplications.openRecentContent}
                        onOpenObject={(targetProjectId, id, revision) =>
                          void openObject(targetProjectId, id, revision)
                        }
                        onOpenTask={(id) => void openUser(id)}
                        onCompose={(text, artifactId) =>
                          applicationCompose(text, artifactId)
                        }
                        onWriteDocument={() => openDocumentDraft()}
                        onDraftDocument={() => composeIntent("document")}
                        onCreateTask={() => composeIntent("task")}
                        onOpenConversation={(targetProjectId, id) =>
                          selectConversation(targetProjectId, id, true)
                        }
                        onCreateConversation={createProjectConversation}
                        onManageProject={manageProject}
                        onOpenAppLink={(link) => {
                          if (link.appId === "morphz.script-studio") {
                            void openScriptLocation({
                              productionId: link.resourceId,
                            });
                            return;
                          }
                          if (link.appId === "morphz.writing") {
                            void openWritingDocument(link.resourceId);
                            return;
                          }
                          setNotice(
                            t("shell.sidebar.openInLauncher", {
                              title: link.title,
                            }),
                          );
                        }}
                        onOpenWriting={
                          prefs.experimentalApps
                            ? (id) => void openWritingDocument(id)
                            : undefined
                        }
                        onNotice={setNotice}
                        metrics={projectMetrics.get(project.id)}
                      />
                    </Suspense>
                  )}
                >
                  <Suspense fallback={null}>
                  {cognitiveView.requested ? null : cognitive.requested ? (
                    <CognitiveOriginalView
                      original={cognitive.value}
                      message={cognitive.message}
                      onRetry={cognitive.reload}
                      toolbarTarget={detailToolbarTarget}
                      state={state}
                      onOpen={openUser}
                    />
                  ) : prefs.localDocument && isLocalDocumentsAvailable() ? (
                    prefs.localDocument.entryKind === "directory" ? (
                      <LocalDirectoryView
                        key={`${localDocIdentityKey}:${prefs.localDocument.localDocId}`}
                        directoryRecord={
                          localDocInitialRef.current?.document.localDocId ===
                          prefs.localDocument.localDocId
                            ? localDocInitialRef.current.document
                            : {
                                localDocId: prefs.localDocument.localDocId,
                                projectId: project.id,
                                entryKind: "directory",
                                fileKind: "directory",
                                title:
                                  prefs.localDocument.title ??
                                  prefs.localDocument.path
                                    .split(/[\\/]/)
                                    .filter(Boolean)
                                    .at(-1) ??
                                  prefs.localDocument.path,
                                lastKnownPath: prefs.localDocument.path,
                                lastSha256: null,
                                sizeBytes: 0,
                                mtimeMs: 0,
                                mimeType: "inode/directory",
                                inLibrary: false,
                                starred: false,
                                pinned: false,
                                archived: false,
                                detached: false,
                                markCount: 0,
                                discussionCount: 0,
                                tags: [],
                                createdAt: "",
                                updatedAt: "",
                                lastOpenedAt: "",
                              }
                        }
                        initialChildPath={prefs.localDocument.selectedChildPath}
                        identityKey={localDocIdentityKey}
                        projectId={project.id}
                        workspace={state}
                        getGeneration={getLocalDocGeneration}
                        localDocumentsRevision={
                          client.domainChangeRevisions?.localDocuments ?? 0
                        }
                        toolbarTarget={detailToolbarTarget}
                        onNotice={setNotice}
                        onOpenArtifact={(id, revision) =>
                          void openUser(id, revision)
                        }
                        onPromoted={(artifactId) => void openUser(artifactId)}
                      />
                    ) : (
                      <LocalDocumentCanvas
                        key={`${localDocIdentityKey}:${prefs.localDocument.localDocId}`}
                        initialResult={localDocInitialRef.current}
                        localDocId={prefs.localDocument.localDocId}
                        identityKey={localDocIdentityKey}
                        projectId={project.id}
                        workspace={state}
                        getGeneration={getLocalDocGeneration}
                        localDocumentsRevision={
                          client.domainChangeRevisions?.localDocuments ?? 0
                        }
                        toolbarTarget={detailToolbarTarget}
                        onNotice={setNotice}
                        onOpenArtifact={(id, revision) =>
                          void openUser(id, revision)
                        }
                        onPromoted={(artifactId) => void openUser(artifactId)}
                        onRemovedFromLibrary={() => {
                          /* Original local file remains intact on disk. */
                        }}
                      />
                    )
                  ) : artifact &&
                    (prefs.readerMode ||
                      artifact.content.kind === "publication" ||
                      artifact.content.kind === "pdf") ? (
                    <Reader
                      client={client}
                      projectId={project.id}
                      artifactId={artifact.id}
                      revision={prefs.artifactRevision}
                      target={prefs.readingTarget}
                      active={true}
                      toolbarTarget={detailToolbarTarget}
                      hideTitleInToolbar={true}
                      onOpen={openReading}
                      onLibrary={() => void readingLibrary()}
                      onJump={(target) =>
                        void openUser(
                          target.artifactId,
                          target.revision,
                          undefined,
                          target.location,
                        )
                      }
                      onTargetConsumed={readingTargetConsumed}
                      onCompose={composeReading}
                      onContext={readingContextChanged}
                      onNotice={setNotice}
                      onNativeDialog={setNativeExportDialog}
                    />
                  ) : artifact ? (
                    <ArtifactEditor
                      compact={compact}
                      autoOpenWebsite={websiteIntent === artifact.id}
                      titleInToolbar={
                        artifact.content.kind === "pdf" ||
                        (!applicationWorkspaceOpen &&
                          artifact.content.kind === "task")
                      }
                      toolbarTarget={
                        creating === "document" ? null : detailToolbarTarget
                      }
                      key={
                        artifact.id +
                        ":" +
                        (prefs.artifactRevision ?? "current") +
                        ":" +
                        (prefs.artifactPage ?? "saved")
                      }
                      artifact={artifact}
                      state={state}
                      client={client}
                      onOpen={(id, revision) => {
                        if (
                          id === artifact.id &&
                          revision === undefined &&
                          artifact.content.kind === "task" &&
                          artifact.content.resultIds.length > 1 &&
                          !document.activeElement?.closest(".version-controls")
                        ) {
                          const resultsSection =
                            document.querySelector<HTMLElement>(".task-results");
                          if (resultsSection) {
                            resultsSection.scrollIntoView({
                              behavior: "smooth",
                              block: "center",
                            });
                            resultsSection
                              .querySelector<HTMLButtonElement>("button:not(:disabled)")
                              ?.focus();
                            return;
                          }
                        }
                        return openUser(id, revision);
                      }}
                      onNotice={setNotice}
                      onTaskInput={(result) => {
                        setDraft(contextKey, {
                          ...draft,
                          intent: undefined,
                          selection: "",
                          revision: artifact.revision,
                          taskResult: result
                            ? {
                                taskId: artifact.id,
                                revision: artifact.revision,
                              }
                            : undefined,
                        });
                        showInput();
                      }}
                      initialRevision={prefs.artifactRevision}
                      initialPage={prefs.artifactPage}
                      onReadAloud={(req) =>
                        setReadAloud({
                          ...req,
                          requestId: ++readAloudSeq.current,
                        })
                      }
                      onOpenReader={() => prefer({ readerMode: true })}
                      onOpenWriting={
                        prefs.experimentalApps
                          ? () => void openWritingDocument(artifact.id)
                          : undefined
                      }
                      onArchived={({ id, title, revision }) => {
                        prefer({
                          artifactId: null,
                          artifactRevision: null,
                          artifactPage: null,
                          readerMode: false,
                        });
                        setArchiveUndo({
                          contentId: id,
                          title,
                          revision,
                        });
                      }}
                      onAskRewrite={(instruction, quote, revision) => {
                        setDraft(contextKey, {
                          ...draft,
                          body: instruction,
                          selection: quote,
                          revision,
                          annotation: undefined,
                          taskResult: undefined,
                          intent: undefined,
                        });
                        showInput();
                      }}
                      onMarksChanged={() => setMarksRefreshKey((v) => v + 1)}
                      onRegisterMarkJump={(jump) => {
                        markJumpRef.current = jump;
                      }}
                      onSelect={selectArtifactQuote}
                    />
                  ) : prefs.view === "inbox" ? (
                    <TaskList
                      state={state}
                      client={client}
                      loading={!client.tasksLoaded}
                      options={taskListOptions(prefs.taskList)}
                      onOptions={(taskList) => prefer({ taskList })}
                      onOpen={openUser}
                      onOpenConversation={(projectId, conversationId) => {
                        if (dialogueSpace && projectId === dialogueSpace.id) {
                          navigate("dialogue");
                          prefer({
                            selectedConversations: {
                              ...prefs.selectedConversations,
                              [projectId]: conversationId,
                            },
                          });
                          return;
                        }
                        void selectConversation(projectId, conversationId);
                      }}
                      onCreate={() => composeIntent("task")}
                      toolbarTarget={pageToolbarTarget}
                      selectedTaskRequest={selectedInboxTask}
                    />
                  ) : prefs.view === "projects" && !prefs.projectOpen ? (
                    <ProjectDirectory
                      key={projectDirectoryVersion}
                      toolbarTarget={pageToolbarTarget}
                      state={state}
                      contentCounts={client.contentCounts}
                      onOpen={openProject}
                      onCreate={() => setCreatingProject(true)}
                      onManage={manageProject}
                      metrics={projectMetrics}
                    />
                  ) : projectStatus(project) !== "active" ? (
                    <section className="retired-project">
                      <h2>
                        {project.deletedAt
                          ? t("shell.project.deletedTitle")
                          : t("shell.project.archivedTitle")}
                      </h2>
                      <p>{t("shell.project.retiredDesc")}</p>
                      <Button
                        variant="secondary"
                        size="sm"
                        className="secondary-action"
                        onClick={() => manageProject(project, "restore")}
                      >
                        {t("shell.project.restore")}
                      </Button>
                      <Button
                        variant="secondary"
                        size="sm"
                        className="secondary-action"
                        onClick={() => navigate("projects")}
                      >
                        {t("shell.project.backToList")}
                      </Button>
                      {state.conversations
                        .filter(
                          (c) =>
                            c.projectId === project.id &&
                            c.id !== project.id &&
                            startedConversations.has(c.id),
                        )
                        .map((c) => (
                          <Button
                            unstyled
                            key={c.id}
                            onClick={() => selectConversation(project.id, c.id)}
                          >
                            {c.title}
                          </Button>
                        ))}
                    </section>
                  ) : dialogueCanvas ? null : (
                    <ObjectCollection
                      key={
                        prefs.view === "content"
                          ? "content-catalog"
                          : project.id
                      }
                      project={project}
                      projects={state.projects}
                      objects={state.artifacts}
                      state={state}
                      client={client}
                      catalog={prefs.view === "content"}
                      catalogScope={contentScope}
                      onScopeChange={selectContentScope}
                      onArchiveUndo={(notice) => setArchiveUndo(notice)}
                      onPurgedIds={(purgedIds) =>
                        setArchiveUndo((current) =>
                          current && purgedIds.includes(current.contentId)
                            ? null
                            : current,
                        )
                      }
                      toolbarTarget={
                        prefs.view === "content" ? pageToolbarTarget : null
                      }
                      openingItemId={isOpening ? (openingHint?.id ?? null) : null}
                      onOpeningHint={beginOpeningHint}
                      onOpen={openUser}
                      onCompose={composeContent}
                      onCreate={composeIntent}
                      onWrite={() => openDocumentDraft()}
                      onResumeDraft={(draftProjectId) =>
                        openDocumentDraft(draftProjectId)
                      }
                      onDiscardDraft={(draftProjectId) => {
                        const discardedId = stagedDraftStorageId(draftProjectId);
                        void stagedDraftFiles.clearStagedDraftFile({
                          draftId: discardedId,
                          scopeProjectId: draftProjectId,
                        });
                        if (lastSyncedDraftRef.current?.draftId === discardedId) {
                          lastSyncedDraftRef.current = null;
                        }
                      }}
                      onOpenWriting={
                        prefs.experimentalApps
                          ? (id) => void openWritingDocument(id)
                          : undefined
                      }
                    />
                  )}
                  </Suspense>
                </ApplicationHost>
              </div>
            </main>
            <div className="exchange-surface" ref={exchange}>
              <ExchangePanel
                open={inputVisible || conversationVisible}
                conversationVisible={conversationVisible}
                scopeRef={setConversationToolbarTarget}
                controls={
                  !dialogueCanvas && (inputVisible || conversationVisible) ? (
                    <ExchangeControls
                      inputVisible={inputVisible}
                      conversationVisible={conversationVisible}
                      readingSelected={exchangeView !== "input"}
                      historyVisible={historyVisible}
                      pinned={inputPinned}
                      unread={!conversationVisible && unseenReply}
                      onInteraction={setInteraction}
                      onPin={toggleInputPin}
                      onHide={hideInput}
                    />
                  ) : undefined
                }
                resize={
                  !dialogueCanvas &&
                  (inputVisible || conversationVisible) &&
                  projectStatus(project) === "active" &&
                  !selectedConversation?.archivedAt
                    ? exchangeResize
                    : undefined
                }
              >
                {conversationVisible &&
                loadingConversationHistory &&
                !displayedInputs.length &&
                !replies.length ? (
                  <section
                    className="conversation"
                    aria-label={t("shell.conversation.currentLabel")}
                    aria-busy="true"
                  >
                    {client.error ? (
                      <ConversationHistoryNotice
                        error={{
                          projectId: conversationProjectId,
                          conversationId,
                          message: client.error,
                        }}
                        projectId={conversationProjectId}
                        conversationId={conversationId}
                        onRetry={() => void client.refresh()}
                      />
                    ) : (
                      <div className="conversation-empty" role="status">
                        <p>{t("shell.conversation.loading")}</p>
                      </div>
                    )}
                  </section>
                ) : conversationVisible ? (
                  <Conversation
                    searchProjectId={project.id}
                    dialogueCanvas={dialogueCanvas}
                    channelDeliveries={
                      dialogueCanvas &&
                      activeChannelAccount
                        ? channelDeliveryMap
                        : undefined
                    }
                    onRetryChannelDelivery={
                      dialogueCanvas &&
                      activeChannelAccount
                        ? handleRetryChannelDelivery
                        : undefined
                    }
                    retryingDeliveryIds={retryingDeliveryIds}
                    activeChannelKind={dialogueCanvas ? activeChannelAccount?.channel : undefined}
                    onPickStarterPrompt={
                      projectStatus(project) === "active" &&
                      !selectedConversation?.archivedAt
                        ? (prompt) => {
                            setDraft(contextKey, { ...draft, body: prompt });
                            requestAnimationFrame(() => {
                              const textarea = input.current;
                              if (!textarea) return;
                              textarea.focus({ preventScroll: true });
                              const end = textarea.value.length;
                              textarea.setSelectionRange(end, end);
                            });
                          }
                        : undefined
                    }
                    notice={
                      client.historyError?.projectId ===
                        conversationProjectId &&
                      client.historyError.conversationId === conversationId ? (
                        <ConversationHistoryNotice
                          error={client.historyError}
                          projectId={conversationProjectId}
                          conversationId={conversationId}
                          onRetry={() => void client.refresh()}
                        />
                      ) : persistentNotice ? (
                        <WorkspaceNotice
                          message={persistentNotice}
                          scrollable
                          onDismiss={() => {
                            // Removing the focused close button must not look
                            // like leaving this still-open reading surface.
                            keepExchangeOpen();
                            (input.current && !input.current.disabled
                              ? input.current
                              : exchange.current?.querySelector<HTMLElement>(
                                  ".exchange-view-tools > button, .conversation",
                                )
                            )?.focus({ preventScroll: true });
                            setNotice("");
                          }}
                        />
                      ) : undefined
                    }
                    hasEarlierHistory={
                      !selectedDraft &&
                      !loadingConversationHistory &&
                      !!client.olderHistoryCursor
                    }
                    onLoadEarlierHistory={client.loadEarlierHistory}
                    onOpenQuote={(quote) => void openTextQuote(quote)}
                    quoteReveal={
                      quoteReveal?.quote.source.kind === "message" &&
                      quoteReveal.quote.source.conversationId === conversationId
                        ? quoteReveal
                        : null
                    }
                    onQuoteUnavailable={(reason) =>
                      setNotice(
                        reason ?? t("shell.notice.messageLocateFailed"),
                      )
                    }
                    toolbarTarget={conversationToolbarTarget}
                    searchToolbarTarget={conversationSearchTarget}
                    onSearchEngage={keepExchangeOpen}
                    onFocusComposer={() =>
                      input.current?.focus({ preventScroll: true })
                    }
                    focusedApplicationId={conversationFocus.applicationId}
                    focusedArtifactId={conversationFocus.artifactId}
                    focusedCognitiveObject={conversationFocus.cognitiveObject}
                    key={conversationId}
                    inputs={displayedInputs}
                    messages={replies}
                    streamConnected={stream.connected}
                    seenReplies={seenReplies}
                    onRead={readReplies}
                    positions={exchangePositions.current}
                    revealInputId={revealedInputs[conversationId] ?? null}
                    revealFollow={revealedFollow[conversationId] ?? true}
                    revealNonce={revealNonces[conversationId] ?? 0}
                    sourceJump={
                      sourceJump?.conversationId === conversationId &&
                      sourceJump.identity === client.boot?.csrfToken
                        ? sourceJump
                        : undefined
                    }
                    onSourceJump={(token) =>
                      setSourceJump((old) => (old?.token === token ? null : old))
                    }
                    onInspect={inspectExecution}
                    onReply={openQuestion}
                    onSupplement={
                      client.boot!.capabilities.directedInput
                        ? supplementOrReply
                        : undefined
                    }
                    state={state}
                    runtime={client.boot!.runtime}
                    conversationId={conversationId}
                    client={client}
                    onOpen={openUser}
                    onOpenStagedDraft={openStagedDraftByProject}
                    onNotice={setNotice}
                    onOpenCognitiveObject={openCognitiveOriginal}
                    onOpenScript={openScript}
                    onRetry={async (id) => {
                      // Retrying removes this focused button once the outbox
                      // advances. Hand focus to a stable control before that
                      // update, not after a reply that may outlive navigation.
                      input.current?.focus({ preventScroll: true });
                      // Retry dispatches an existing input in place. Keep the
                      // reader's current follow mode, even for an older row.
                      try {
                        await client.dispatchInput(id);
                      } catch (error) {
                        if (!client.boot?.localSavedInputIds.includes(id))
                          setNotice(
                            error instanceof Error
                              ? error.message
                              : t("shell.notice.sendFailed"),
                          );
                      }
                    }}
                    onEditFailedInput={(id) => {
                      const result = client.discardSavedInput(id);
                      if (!result.ok) {
                        if (result.error) setNotice(result.error);
                        return;
                      }
                      updateDraft(contextKey, (current) =>
                        mergeFailedInputIntoDraft(
                          current,
                          result.entry.operation,
                        ),
                      );
                      showInput();
                      input.current?.focus({ preventScroll: true });
                    }}
                    onDiscardFailedInput={(id) => {
                      const result = client.discardSavedInput(id);
                      if (!result.ok && result.error) setNotice(result.error);
                    }}
                    onResend={async (id) => {
                      const original = state.inputs.find(
                        (item) => item.id === id,
                      );
                      if (
                        !original ||
                        original.author.actantId !== client.boot?.actantId
                      )
                        throw new Error(
                          t("shell.notice.originalMessageUnavailable"),
                        );
                      input.current?.focus({ preventScroll: true });
                      setRevealedFollow((old) =>
                        old[conversationId] === true
                          ? old
                          : { ...old, [conversationId]: true },
                      );
                      setRevealNonces((old) => ({
                        ...old,
                        [conversationId]: (old[conversationId] ?? 0) + 1,
                      }));
                      await client.execute(
                        resendRecordedInput(original),
                        true,
                        undefined,
                        crypto.randomUUID(),
                        (inputId) => {
                          setRevealedInputs((old) => ({
                            ...old,
                            [conversationId]: inputId,
                          }));
                        },
                      );
                    }}
                  />
                ) : null}
                <div className="composer-dock">
                  {projectStatus(project) === "active" &&
                    !selectedConversation?.archivedAt && (
                      <div
                        className="application-dock-slot"
                        data-expanded={inputVisible || undefined}
                      >
                        <ApplicationDock
                          compactWithExchange={!dialogueCanvas && inputVisible}
                          hasDesktopBrowser={hasDesktopBrowser}
                          includeExperimental={prefs.experimentalApps}
                          applications={dockCatalogEntries}
                          cognitiveChoice={{
                            scopeKey: cognitiveChoiceScopeKey,
                            selectedKey: cognitiveInputEntry?.key,
                            onChoose: requestCognitiveApplicationChoice,
                            onOpen: requestCognitiveGui,
                          }}
                          pinned={prefs.dockApplications}
                          sidebarPinned={savedSidebarKeys}
                          onPinSidebar={toggleSidebarPin}
                          onDropSidebar={dropSidebarPin}
                          sidebarDropTargetRef={sidebarNavRef}
                          onSidebarDragState={setSidebarDragState}
                          activeKey={
                            cognitiveView.value
                              ? `cognitive:${cognitiveView.value.authority.appId}@${cognitiveView.value.authority.version}#${cognitiveView.value.authority.definitionHash}`
                              : activeInstance
                                ? `${activeInstance.applicationId}@${activeInstance.applicationVersion}`
                                : undefined
                          }
                          onPinned={(dockApplications) =>
                            prefer({ dockApplications })
                          }
                          onManage={() => {
                            const owner = personalSpace("desk");
                            navigate("desk");
                            if (owner)
                              prefer({
                                applications: {
                                  ...prefs.applications,
                                  [owner.id]: null,
                                },
                              });
                          }}
                          onOpenCoreSurface={openCoreSurface}
                          onLaunch={launchDockApplication}
                          runningKeys={allRunningKeys}
                          closingKeys={closingRunningKeys}
                          runningUnpinned={dockUnpinnedRunningEntries}
                          showRunningTray={!sidebarVisible || !prefs.sidebar}
                          onActivateRunning={openRunningApplication}
                          onCloseRunning={(key) =>
                            void closeRunningApplication(key)
                          }
                        />
                      </div>
                    )}
                  {projectStatus(project) !== "active" ? (
                    <div className="archived-conversation-note">
                      <span>
                        {project.deletedAt
                          ? t("shell.project.deletedBanner")
                          : t("shell.project.archivedBanner")}
                      </span>
                      <Button
                        unstyled
                        onClick={() => manageProject(project, "restore")}
                      >
                        {t("shell.project.restore")}
                      </Button>
                    </div>
                  ) : selectedConversation?.archivedAt ? (
                    <div className="archived-conversation-note">
                      <span>{t("shell.conversation.archivedBanner")}</span>
                      <Button
                        unstyled
                        onClick={() =>
                          void client
                            .execute({
                              type: "update-conversation",
                              conversationId,
                              expectedRevision: selectedConversation.revision,
                              archived: false,
                            })
                            .catch((e) => setNotice(e.message))
                        }
                      >
                        {t("shell.conversation.restore")}
                      </Button>
                    </div>
                  ) : inputVisible ? (
                    <section
                      ref={libraryPickerAnchorRef}
                      className="composer"
                      id="global-composer"
                      aria-label={t("shell.composer.ariaLabel")}
                    >
                      <div
                        className="question-composer-slot"
                        ref={setQuestionComposerSlot}
                      />
                      <div
                        className="composer-attachment-slot"
                        ref={setAttachmentSlot}
                      />
                      {currentLibraryRefs.length > 0 && (
                        <div
                          className="composer-library-refs"
                          role="group"
                          aria-label={t("shell.composer.referencedLibrary")}
                        >
                          {currentLibraryRefs.map((item) => {
                            const draftRef = item.stagedDraft;
                            return (
                              <div
                                key={item.id}
                                className="composer-library-ref-pill"
                              >
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="xs"
                                  onClick={() =>
                                    draftRef
                                      ? openStagedDraftByProject(
                                          draftRef.scopeProjectId,
                                        )
                                      : void openUser(item.id)
                                  }
                                  title={
                                    draftRef
                                      ? t("shell.composer.openDraft", {
                                          title: item.title,
                                        })
                                      : t("shell.composer.openLibrary", {
                                          title: item.title,
                                        })
                                  }
                                >
                                  {draftRef ? (
                                    <SquarePen size={12} aria-hidden="true" />
                                  ) : (
                                    <BookMarked size={12} aria-hidden="true" />
                                  )}
                                  <span className="truncate">
                                    {draftRef
                                      ? t("shell.scope.draftPrefix", {
                                          title: item.title,
                                        })
                                      : item.title}
                                  </span>
                                </Button>
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="icon-xs"
                                  aria-label={t("shell.composer.removeRef", {
                                    title: item.title,
                                  })}
                                  onClick={() => removeLibraryRef(item.id)}
                                >
                                  <X size={12} aria-hidden="true" />
                                </Button>
                              </div>
                            );
                          })}
                        </div>
                      )}
                      <LibraryReferencePicker
                        ref={libraryPickerRef}
                        open={Boolean(libraryPicker)}
                        mode={libraryPicker?.mode ?? "menu"}
                        query={libraryPicker?.query ?? ""}
                        anchorRef={libraryPickerAnchorRef}
                        selectedIds={currentLibraryRefIds}
                        client={client}
                        projects={state.projects}
                        currentProjectId={project.id}
                        onQueryChange={(q) =>
                          setLibraryPicker((prev) =>
                            prev ? { ...prev, query: q } : null,
                          )
                        }
                        onSelect={selectLibraryRef}
                        onClose={() => setLibraryPicker(null)}
                      />
                      <div ref={setDictationSlot} />
                      {!!draft.textQuotes?.length && (
                        <TextQuoteDrafts
                          quotes={draft.textQuotes}
                          disabled={
                            sending ||
                            !!draft.pendingSupplement ||
                            cognitiveInputBlocked
                          }
                        />
                      )}
                      {draft.continuation && (
                        <div
                          className="composer-continuation"
                          role="group"
                          aria-label={t("shell.composer.supplementTarget")}
                        >
                          <span
                            title={
                              draft.continuationLabel ||
                              state.inputs.find(
                                (i) => i.id === draft.continuation!.inputId,
                              )?.body
                            }
                          >
                            {draft.continuationLabel ||
                              state.inputs.find(
                                (i) => i.id === draft.continuation!.inputId,
                              )?.body ||
                              t("shell.composer.originalWorkUnavailable")}
                          </span>
                          <Button
                            unstyled
                            className="icon-button"
                            aria-label={t("shell.composer.cancelSupplement")}
                            disabled={sending || !!draft.pendingSupplement}
                            onClick={() => {
                              setDraft(contextKey, {
                                ...draft,
                                continuation: undefined,
                                continuationLabel: undefined,
                                continuationSource: undefined,
                                continuationFailure: undefined,
                              });
                              setInputErrors((old) => ({
                                ...old,
                                [contextKey]: "",
                              }));
                              input.current?.focus();
                            }}
                          >
                            <X />
                          </Button>
                        </div>
                      )}
                      {draft.selection && !draft.continuation && (
                        <div className="selection-quote">
                          {draft.reading && (
                            <small>
                              {draft.reading.book.title} ·{" "}
                              {draft.reading.chapter}
                            </small>
                          )}
                          <blockquote>{draft.selection}</blockquote>
                          <Button
                            unstyled
                            aria-label={t("shell.composer.removeRefSimple")}
                            onClick={() =>
                              setDraft(contextKey, {
                                ...draft,
                                selection: "",
                                reading: undefined,
                                skipReading: true,
                                annotation: false,
                              })
                            }
                          >
                            <X />
                          </Button>
                        </div>
                      )}
                      {!draft.selection &&
                        !draft.reading &&
                        !draft.continuation &&
                        !draft.taskResult &&
                        !draft.scriptGeneration &&
                        !detachedAssociation &&
                        readingExpected &&
                        (draft.skipReading ? (
                          <Button
                            unstyled
                            className="reading-context-restore"
                            onClick={() => {
                              input.current?.focus({ preventScroll: true });
                              setDraft(contextKey, {
                                ...draft,
                                skipReading: false,
                              });
                            }}
                          >
                            {t("shell.composer.attachReadingPosition")}
                          </Button>
                        ) : (
                          <ReadingContext
                            focus={currentReading?.focus ?? null}
                            onRemove={() => {
                              input.current?.focus({ preventScroll: true });
                              setDraft(contextKey, {
                                ...draft,
                                skipReading: true,
                              });
                            }}
                          />
                        ))}
                      {draft.annotation && !draft.continuation && (
                        <div className="annotation-mode">
                          <span>{t("shell.composer.saveAsAnnotation")}</span>
                          <Button
                            unstyled
                            onClick={() =>
                              setDraft(contextKey, {
                                ...draft,
                                annotation: false,
                              })
                            }
                          >
                            {t("shell.composer.switchToQuestion")}
                          </Button>
                        </div>
                      )}
                      {isCloudWorkspaceSurface &&
                        client.online &&
                        client.boot &&
                        !client.boot.runtime.model &&
                        client.boot.capabilities.modelSettings &&
                        !dismissedNoModelBanner && (
                          <div
                            className="flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/40 px-3 py-1.5 text-xs text-muted-foreground mb-1.5"
                            role="status"
                          >
                            <span>
                              {t("shell.composer.noDefaultModel")}
                            </span>
                            <div className="flex items-center gap-1.5 shrink-0">
                              <Button
                                type="button"
                                variant="secondary"
                                size="sm"
                                onClick={() => setSettingsSection("models")}
                              >
                                {t("shell.composer.configureModel")}
                              </Button>
                              <Button
                                unstyled
                                className="icon-button"
                                aria-label={t("shell.composer.dismissNoModel")}
                                onClick={() => setDismissedNoModelBanner(true)}
                              >
                                <X />
                              </Button>
                            </div>
                          </div>
                        )}
                      <div className="composer-writing">
                        <Textarea
                          unstyled
                          ref={input}
                          aria-label={t("shell.composer.inputAriaLabel")}
                          placeholder={
                            draft.continuation
                              ? t("shell.composer.placeholderSupplement")
                              : draft.annotation
                                ? t("shell.composer.placeholderAnnotation")
                                : draft.taskResult
                                  ? t("shell.composer.placeholderTaskResult")
                                  : draft.intent
                                    ? inputIntents[draft.intent].placeholder
                                    : t("shell.composer.placeholderDefault")
                          }
                          rows={2}
                          aria-invalid={!!draftLengthError || undefined}
                          value={draft.body}
                          disabled={
                            sending ||
                            !!draft.pendingSupplement ||
                            cognitiveInputBlocked
                          }
                          onChange={(e) => {
                            const nextBody = e.target.value;
                            const caret = e.target.selectionStart ?? nextBody.length;
                            setDraft(contextKey, {
                              ...draft,
                              body: nextBody,
                              revision: artifact
                                ? (draft.revision ?? artifact.revision)
                                : null,
                            });
                            if (inputErrors[contextKey])
                              setInputErrors((old) => ({
                                ...old,
                                [contextKey]: "",
                              }));
                            if (
                              !draft.annotation &&
                              !draft.taskResult &&
                              !cognitiveInputBlocked &&
                              client.online
                            ) {
                              const trigger = detectAtLibraryTrigger(
                                nextBody,
                                caret,
                              );
                              if (trigger) {
                                setLibraryPicker({
                                  mode: "at",
                                  trigger: {
                                    start: trigger.start,
                                    end: trigger.end,
                                  },
                                  query: trigger.query,
                                });
                              } else {
                                setLibraryPicker((prev) =>
                                  prev?.mode === "at" ? null : prev,
                                );
                              }
                            }
                          }}
                          onKeyDown={(event) => {
                            if (
                              event.nativeEvent.isComposing ||
                              event.keyCode === 229
                            )
                              return;
                            if (libraryPickerRef.current?.handleKeyDown(event))
                              return;
                            const mode = inputDispatchMode(
                              event.nativeEvent,
                              prefs.sendShortcut,
                              prefs.sendBindings,
                            );
                            if (mode) {
                              event.preventDefault();
                              if (client.online && !cognitiveInputBlocked)
                                void sendWithStagedDraft(
                                  draft.annotation === true,
                                  mode,
                                );
                            }
                          }}
                        />
                      </div>
                      {draft.continuationFailure === "closed" &&
                        draft.continuation && (
                          <div className="continuation-follow-up">
                            {!inputErrors[contextKey] && (
                              <small>{t("shell.composer.workEndedNote")}</small>
                            )}
                            <Button
                              variant="link"
                              className="text-button"
                              onClick={() => {
                                setDraft(contextKey, {
                                  ...draft,
                                  continuation: undefined,
                                  continuationLabel: undefined,
                                  continuationSource: undefined,
                                  continuationFailure: undefined,
                                  pendingSupplement: undefined,
                                });
                                setInputErrors((old) => ({
                                  ...old,
                                  [contextKey]: "",
                                }));
                                input.current?.focus();
                              }}
                            >
                              {t("shell.composer.sendAsPlainMessage")}
                            </Button>
                          </div>
                        )}
                      {draft.pendingSupplement && !sending && (
                        <small className="continuation-pending" role="status">
                          {t("shell.composer.verifyingDelivery")}
                        </small>
                      )}
                      <ComposerActionBar
                        status={(() => {
                          const showModelStatus =
                            !client.online ||
                            (draft.taskResult && !draft.continuation) ||
                            (!draft.annotation &&
                              !client.boot!.runtime.connected);
                          const channelHintText =
                            dialogueCanvas &&
                            activeChannelAccount
                              ? channelComposerHintText(activeChannelAccount)
                              : null;
                          return (
                            <ComposerStatus
                              error={draftLengthError ?? inputErrors[contextKey]}
                            >
                              {showModelStatus ? (
                                <small className="model-status">
                                  <span className="model-status-label">
                                    {!client.online
                                      ? t("shell.connection.appOffline")
                                      : draft.taskResult && !draft.continuation
                                        ? t("shell.composer.submitTaskResultBy", {
                                            actor: actorName(
                                              state,
                                              client.boot!.actantId,
                                            ),
                                          })
                                        : client.boot!.runtime.configured
                                          ? client.boot!.runtime.error
                                            ? t("shell.connection.agentErrorSaved")
                                            : t("shell.connection.agentConnecting")
                                          : t(
                                              "shell.connection.agentNotConnectedSaved",
                                            )}
                                  </span>
                                  {(!client.online || !draft.taskResult) && (
                                    <Button
                                      variant="link"
                                      className="text-button"
                                      aria-label={t("shell.connection.details")}
                                      onClick={() => setConnectionOpen(true)}
                                    >
                                      <Link2 aria-hidden="true" />
                                      <span>{t("shell.connection.details")}</span>
                                    </Button>
                                  )}
                                </small>
                              ) : channelHintText ? (
                                <ChannelComposerHint
                                  account={activeChannelAccount!}
                                  onUpdated={(updated) => {
                                    applyActiveChannelAccount(updated);
                                    setChannelListVersion((v) => v + 1);
                                  }}
                                  onClaimOrRebind={(account) =>
                                    setChannelOnboarding({ account })
                                  }
                                  onError={(msg) => setNotice(msg)}
                                />
                              ) : null}
                            </ComposerStatus>
                          );
                        })()}
                        scope={
                          <ComposerScope
                            showPlainScope={showPlainComposerScope}
                            expandable={
                              !!(
                                cognitiveInputTarget ||
                                (showPlainComposerScope &&
                                  inputCognitiveApplications.length > 0) ||
                                draft.scriptGeneration ||
                                (!detachedAssociation &&
                                  !draft.continuation &&
                                  (draft.taskResult ||
                                    draft.intent ||
                                    (artifact && draft.selection)))
                              )
                            }
                            label={
                              draft.continuation
                                ? t("shell.composer.scopeSupplement")
                                : draft.taskResult
                                  ? t("shell.composer.scopeTaskResult")
                                  : (cognitiveInputLabel ??
                                    composerIntentLabel ??
                                    composerScopeTitle)
                            }
                            description={composerScopeDescription}
                            dismissal={
                              draft.continuation
                                ? undefined
                                : draft.taskResult || draft.intent
                                  ? {
                                      label: draft.taskResult
                                        ? t("shell.composer.cancelTaskResult")
                                        : t("shell.composer.cancelIntent", {
                                            intent: composerIntentLabel ?? "",
                                          }),
                                      disabled:
                                        sending || !!draft.pendingSupplement,
                                      onRemove: () =>
                                        removeComposerReference("intent"),
                                    }
                                  : draft.scriptGeneration
                                    ? {
                                        label: t("shell.composer.cancelScriptRef"),
                                        disabled:
                                          sending || !!draft.pendingSupplement,
                                        onRemove: () =>
                                          removeComposerReference(
                                            "scriptGeneration",
                                          ),
                                      }
                                    : canDetachComposerScope
                                      ? {
                                          label: t(
                                            "shell.composer.removeInputAssociation",
                                          ),
                                          disabled:
                                            sending ||
                                            !!draft.pendingSupplement,
                                          onRemove: () =>
                                            removeComposerReference(
                                              "association",
                                            ),
                                        }
                                      : undefined
                            }
                            onOpenChange={(open) => {
                              if (!open) scopeMenuOrigin.current = undefined;
                              else if (scopeMenuOrigin.current === undefined)
                                scopeMenuOrigin.current =
                                  cognitiveChoiceScopeKey;
                            }}
                          >
                            <div className="composer-meta">
                              {(cognitiveInputTarget ||
                                inputCognitiveApplications.length > 0) && (
                                <div className="cognitive-application-scope">
                                  <strong>
                                    {t("shell.composer.cognitiveAppHeading")}
                                  </strong>
                                  {cognitiveInputTarget && (
                                    <>
                                      <small>{cognitiveInputLabel}</small>
                                      <small>
                                        {
                                          cognitiveInputTarget.authority
                                            .serviceId
                                        }{" "}
                                        ·{" "}
                                        {
                                          cognitiveInputTarget.authority
                                            .dataAuthorityId
                                        }{" "}
                                        · {t("shell.composer.dataConnection")}{" "}
                                        {cognitiveInputTarget.connectionId}
                                      </small>
                                      {cognitiveInputUnavailable && (
                                        <small role="status">
                                          {t(
                                            "shell.composer.cognitiveAppUnavailable",
                                          )}
                                        </small>
                                      )}
                                    </>
                                  )}
                                  <div className="cognitive-application-scope-actions">
                                    <Button
                                      variant="link"
                                      className="text-button"
                                      disabled={!!cognitiveChoiceBlocked}
                                      onClick={() =>
                                        requestCognitiveApplicationChoice(
                                          undefined,
                                          scopeMenuOrigin.current ?? "",
                                        )
                                      }
                                    >
                                      {cognitiveInputTarget
                                        ? t("shell.composer.changeInputApp")
                                        : t("shell.composer.selectInputApp")}
                                    </Button>
                                    {cognitiveInputTarget && (
                                      <Button
                                        variant="link"
                                        className="text-button"
                                        disabled={!!cognitiveChoiceBlocked}
                                        onClick={() =>
                                          chooseInputApplication(
                                            null,
                                            scopeMenuOrigin.current ?? "",
                                            contextKey,
                                          )
                                        }
                                      >
                                        {t("shell.composer.removeInputApp")}
                                      </Button>
                                    )}
                                  </div>
                                  {cognitiveChoiceBlocked && (
                                    <small>{cognitiveChoiceBlocked}</small>
                                  )}
                                </div>
                              )}
                              {draft.scriptGeneration && (
                                <span
                                  className="composer-intent"
                                  data-testid="script-input-reference"
                                >
                                  {t("shell.composer.scriptRequestPrefix")}
                                  {client.scriptVersionTitle(
                                    draft.scriptGeneration.productionId,
                                    draft.scriptGeneration.targetId,
                                    draft.scriptGeneration.baseRevision,
                                  ) ?? draft.scriptGeneration.targetId}{" "}
                                  · v{draft.scriptGeneration.baseRevision}
                                  <Button
                                    unstyled
                                    className="icon-button"
                                    aria-label={t(
                                      "shell.composer.removeScriptRef",
                                    )}
                                    disabled={sending}
                                    onClick={() =>
                                      removeComposerReference(
                                        "scriptGeneration",
                                      )
                                    }
                                  >
                                    <X />
                                  </Button>
                                </span>
                              )}
                              {!detachedAssociation && !draft.continuation && (
                                <span
                                  className="context-chip"
                                  title={
                                    composerScopeTitle +
                                    (draft.revision
                                      ? " · v" + draft.revision
                                      : "")
                                  }
                                >
                                  <Link2 />
                                  {composerScopeTitle}
                                  {draft.revision
                                    ? " · v" + draft.revision
                                    : ""}
                                </span>
                              )}
                              {!draft.continuation &&
                                (draft.taskResult || draft.intent) && (
                                  <div
                                    className={
                                      "composer-intent" +
                                      (draft.taskResult
                                        ? " task-result-intent"
                                        : "")
                                    }
                                  >
                                    <span
                                      title={
                                        draft.taskResult
                                          ? t(
                                              "shell.composer.submitResultComplete",
                                            )
                                          : composerIntentLabel
                                      }
                                    >
                                      {draft.taskResult
                                        ? t(
                                            "shell.composer.submitResultCompleteRev",
                                            {
                                              revision:
                                                draft.taskResult.revision,
                                            },
                                          )
                                        : composerIntentLabel}
                                    </span>
                                    <Button
                                      unstyled
                                      className="icon-button"
                                      aria-label={
                                        draft.taskResult
                                          ? t(
                                              "shell.composer.changeToPlainInput",
                                            )
                                          : t("shell.composer.removeIntent")
                                      }
                                      title={
                                        draft.taskResult
                                          ? t(
                                              "shell.composer.changeToPlainInputHint",
                                            )
                                          : t("shell.composer.removeIntent")
                                      }
                                      onClick={() =>
                                        removeComposerReference("intent")
                                      }
                                    >
                                      <X />
                                    </Button>
                                  </div>
                                )}
                              {artifact && draft.selection && (
                                <Button
                                  unstyled
                                  disabled={
                                    !!draft.continuation ||
                                    !draft.body.trim() ||
                                    sending ||
                                    !client.online
                                  }
                                  onClick={() => {
                                    input.current?.focus();
                                    void send(true);
                                  }}
                                >
                                  {t("shell.composer.saveAsAnnotation")}
                                </Button>
                              )}
                            </div>
                          </ComposerScope>
                        }
                        media={
                          <>
                            <MessageAttachments
                              variant="menu"
                              association={
                                detachedAssociation
                                  ? {
                                      disabled:
                                        sending ||
                                        !!draft.pendingSupplement ||
                                        !!draft.continuation,
                                      onRestore: () => {
                                        if (
                                          !origin.isActive() ||
                                          currentContext.current !==
                                            contextKey ||
                                          sending
                                        )
                                          return;
                                        updateDraft(contextKey, (current) => ({
                                          ...current,
                                          detachedAssociation: false,
                                          skipReading: false,
                                        }));
                                        input.current?.focus({
                                          preventScroll: true,
                                        });
                                      },
                                    }
                                  : undefined
                              }
                              creation={{
                                disabled:
                                  sending ||
                                  speechRecording ||
                                  !client.online ||
                                  !!draft.pendingSupplement ||
                                  !!draft.continuation ||
                                  !!draft.continuationFailure ||
                                  !!draft.annotation ||
                                  !!draft.taskResult ||
                                  !!draft.scriptGeneration ||
                                  !!draft.reading ||
                                  !!draft.cognitiveObject ||
                                  cognitiveSurface?.kind === "original",
                                builtinDisabled:
                                  !!draft.cognitiveApplication ||
                                  !!cognitiveSurface,
                                cognitiveDisabled: (choice) =>
                                  cognitiveCreationConflicts(draft, choice, {
                                    projectId: project!.id,
                                    expectedContextKey: contextKey,
                                    currentContextKey: contextKey,
                                    cognitiveSurface,
                                  }),
                                disabledReason: t(
                                  "shell.composer.intentDisabledReason",
                                ),
                                choices:
                                  cognitiveCreationChoices(
                                    applicationDirectory,
                                  ),
                                onBuiltin: (intent) =>
                                  prepareBuiltinInput(
                                    intent,
                                    cognitiveChoiceScopeKey,
                                    contextKey,
                                  ),
                                onCognitive: (choice) =>
                                  chooseInputApplication(
                                    choice.target,
                                    cognitiveChoiceScopeKey,
                                    contextKey,
                                    choice,
                                  ),
                              }}
                              capture={
                                !client.boot?.capabilities.cloudWorkspaceProjection ||
                                (typeof window !== "undefined" &&
                                  window.morphzDesktop?.capture)
                                  ? {
                                      title: t(
                                        "shell.composer.screenshotTitle",
                                        {
                                          key: /Mac/.test(navigator.platform)
                                            ? "Option"
                                            : "Alt",
                                        },
                                      ),
                                      disabled:
                                        cognitiveInputBlocked ||
                                        sending ||
                                        !!draft.pendingSupplement ||
                                        !!uploadingDrafts[contextKey] ||
                                        !client.online ||
                                        (draft.attachments?.length ?? 0) >= 8,
                                      onSelect: inputTools.openCapture,
                                    }
                                  : undefined
                              }
                              key={`attachments:${contextKey}`}
                              inputRef={input}
                              previewTarget={attachmentSlot}
                              client={client}
                              attachments={draft.attachments ?? []}
                              fileDrop={executionComposer.fileDrop}
                              allowAdd={
                                !!draft.continuation ||
                                (!draft.annotation && !draft.taskResult)
                              }
                              disabled={
                                cognitiveInputBlocked ||
                                sending ||
                                !!draft.pendingSupplement ||
                                !!uploadingDrafts[contextKey] ||
                                !client.online
                              }
                              onBusy={inputTools.attachmentsBusyChanged}
                              onChange={inputTools.attachmentsChanged}
                              onError={inputTools.attachmentError}
                              libraryReference={{
                                disabled:
                                  sending ||
                                  !!draft.pendingSupplement ||
                                  !!draft.annotation ||
                                  !!draft.taskResult ||
                                  cognitiveInputBlocked ||
                                  !client.online,
                                onSelect: () =>
                                  setLibraryPicker({ mode: "menu", query: "" }),
                              }}
                            />
                          </>
                        }
                        microphone={
                          <Button
                            unstyled
                            className="icon-button"
                            aria-label={t("shell.composer.voiceInput")}
                            aria-pressed={speechRecording}
                            data-recording={speechRecording || undefined}
                            title={
                              speechRecording
                                ? t("shell.composer.stopDictation")
                                : t("shell.composer.startDictation")
                            }
                            disabled={
                              (cognitiveInputBlocked ||
                                sending ||
                                !!draft.pendingSupplement ||
                                !client.online) &&
                              !speechRecording
                            }
                            onClick={inputTools.toggleDictation}
                          >
                            {speechRecording ? <Square /> : <Mic />}
                          </Button>
                        }
                        capacity={
                          !draft.continuation &&
                          client.boot!.capabilities.modelSettings && (
                            <ComposerContextCapacity
                              liveUsages={stream.contextUsages}
                              model={modelPreference ?? null}
                              identityGeneration={client.boot!.csrfToken}
                              online={
                                client.online && client.boot!.runtime.connected
                              }
                              scope={
                                selectedDraft
                                  ? undefined
                                  : {
                                      projectId: project.id,
                                      conversationId,
                                    }
                              }
                            />
                          )
                        }
                        settings={
                          <ComposerExecutionSettings
                            browserAvailable={executionComposer.canBindBrowser}
                            currentBrowser={executionComposer.currentBrowser}
                            currentBrowserTargetId={
                              executionComposer.currentBrowserTargetId
                            }
                            sessionIdentity={client.boot!.csrfToken}
                            cloudWorkspace={isCloudWorkspaceSurface}
                            runtimeConnected={client.boot!.runtime.connected}
                            onConfigureModels={
                              client.boot!.capabilities.modelSettings
                                ? () => setSettingsSection("models")
                                : undefined
                            }
                            onOpenConnection={() => setConnectionOpen(true)}
                            onAddExecutionNode={openAddExecutionNode}
                            current={client.boot!.runtime.model}
                            model={modelPreference}
                            reasoning={effectiveReasoning}
                            evaluation={sessionEvaluation.enabled ? {
                              ...sessionEvaluation,
                              scopeKind: sessionEvaluation.snapshot?.source === "runtime" ||
                                sessionEvaluation.snapshot?.canUpdate
                                ? sessionEvaluation.snapshot.scope.kind
                                : "not_started",
                              once: !!requestEvaluation,
                              setOnce: (once) => updateDraft(contextKey, (current) => ({
                                ...current,
                                requestEvaluation: once ? { model: null, reasoningEffort: null } : undefined,
                              }), surfaceDraft),
                            } : undefined}
                            preferences={composerPreferences}
                            canChooseRequestApproval={canChooseRequestApproval}
                            onExecutionSelection={onExecutionSelection}
                            onResolvedReasoningChange={handleResolvedReasoningChange}
                            continuation={!!draft.continuation}
                                  sessionScope={
                                    selectedDraft
                                      ? undefined
                                      : {
                                          projectId: (codeProject ?? project).id,
                                          conversationId,
                                        }
                                  }
                            directoryCount={
                              directoryState.scope === directoryScope
                                ? directoryState.grants.length
                                : 0
                            }
                            directoryReady={
                              !canAuthorizeDirectories ||
                              (directoryState.scope === directoryScope &&
                                directoryState.ready)
                            }
                            disabled={
                              cognitiveInputBlocked ||
                              sending ||
                              !client.online ||
                              !client.boot!.runtime.connected ||
                              !!draft.annotation ||
                              !!draft.taskResult
                            }
                            onModelChange={(model) => {
                              const catalog = modelCatalogCache.get(
                                `${applicationIdentity()}:models`,
                              ) as ModelCatalog | undefined;
                              const currentEffort =
                                effectiveReasoning !== undefined
                                  ? effectiveReasoning
                                  : requestEvaluation &&
                                      sessionEvaluation.defaults.reasoningEffort !== null
                                    ? sessionEvaluation.defaults.reasoningEffort
                                    : catalog?.reasoning?.current ?? undefined;
                              const nextReasoning = catalog?.reasoning
                                ? resolveReasoningEffort(
                                    reasoningLevels(catalog, model ||
                                      (requestEvaluation && sessionEvaluation.defaults.model) || ""),
                                    currentEffort,
                                  )
                                : effectiveReasoning;
                              editInference(model || null, nextReasoning ?? null);
                            }}
                            onReasoningChange={(effort) => editInference(
                              modelPreference ?? (requestEvaluation && effort ? sessionModel : null),
                              effort ?? null,
                            )}
                            permissionControls={
                              canAuthorizeDirectories ? (
                                <AgentDirectories
                                  variant="settings"
                                  key={`${client.boot!.csrfToken}:${directoryScope}`}
                                  projectId={(codeProject ?? project).id}
                                  conversationId={conversationId}
                                  identity={client.boot!.csrfToken}
                                  previewTarget={null}
                                  disabled={
                                    sending ||
                                    !client.online ||
                                    !!draft.continuation
                                  }
                                  onSelecting={
                                    inputTools.directorySelectingChanged
                                  }
                                  onState={setDirectoryState}
                                  onError={inputTools.attachmentError}
                                />
                              ) : undefined
                            }
                          />
                        }
                        send={sendButton}
                      />
                    </section>
                  ) : (
                    <div className="composer-collapsed-entry">
                      <CollapsedComposerEntry
                        buttonRef={toggle}
                        agentName={agentName}
                        shortcut={shortcut}
                        state={collapsedState!}
                        unseenReply={unseenReply}
                        orbMode={Boolean(workSurface.defaultExchangeCollapsed)}
                        onOpen={() => {
                          showInput();
                          if (
                            collapsedState &&
                            collapsedState.kind !== "idle" &&
                            collapsedState.kind !== "offline" &&
                            !conversationVisible
                          ) {
                            setInteraction("recent");
                          }
                        }}
                        allowMotion={prefs.motion !== "reduce"}
                      />
                      {executionComposer.fileDrop.addLocal && (
                        <MessageAttachments
                          key={`collapsed-attachments:${contextKey}`}
                          variant="drop"
                          inputRef={input}
                          contentRef={main}
                          previewTarget={null}
                          client={client}
                          attachments={draft.attachments ?? []}
                          fileDrop={executionComposer.fileDrop}
                          disabled={
                            sending ||
                            !!uploadingDrafts[contextKey] ||
                            !client.online
                          }
                          onFileDrop={showInput}
                          onBusy={inputTools.attachmentsBusyChanged}
                          onChange={inputTools.attachmentsChanged}
                          onError={(message) => {
                            if (
                              message &&
                              origin.isActive() &&
                              currentContext.current === contextKey
                            )
                              showInput();
                            inputTools.attachmentError(message);
                          }}
                        />
                      )}
                      {draft.textQuotes?.some((quote) =>
                        quote.comment.trim(),
                      ) && sendButton}
                    </div>
                  )}
                </div>
              </ExchangePanel>
            </div>
          </div>
          {persistentNotice && !conversationVisible && (
            <WorkspaceNotice
              message={persistentNotice}
              onDismiss={() => setNotice("")}
            />
          )}
          </div>
          {transientNotice && (
            <WorkspaceToast
              message={transientNotice}
              onDismiss={() => setNotice("")}
            />
          )}
        </div>
        {inspectorControls}
        {(executions || subjectView || collaborationVisible) &&
          !understandingOpen && (
            <SubjectSidebar
              client={client}
              toolStream={stream}
              profile={profile}
              presence={presence}
              allowMotion={prefs.motion !== "reduce"}
              view={
                collaborationVisible && !subjectView
                  ? "annotations"
                  : (subjectView ?? "activity")
              }
              onView={selectSubjectView}
              activeContributionId={activeAppContributionId}
              onSelectContribution={handleSelectAppContribution}
              layout={rightInspector}
              onResize={resizeInspector}
              onClose={closeInspector}
              detail={!!(executions?.inputId || executions?.threadId)}
              onBack={subjectInspector.back}
              onInspect={subjectInspector.selectScope}
              onOpen={openUser}
              onModels={
                client.boot!.capabilities.modelSettings
                  ? () => setSettingsSection("models")
                  : undefined
              }
              onConnection={() => setConnectionOpen(true)}
              directories={directoryState}
              directoryScope={directoryScope}
              directorySupported={directorySupported}
              directoryAvailable={canAuthorizeDirectories}
              contribution={
                genericInspectorOwner === "monitor"
                  ? createMonitorInspectorContribution({
                      scopeKey: JSON.stringify([client.boot!.centerId, client.boot!.principalId, project.id]),
                      projectId: project.id,
                      online: client.online,
                      conversationId,
                    })
                  : genericInspectorOwner === "annotations" && artifact
                  ? createAnnotationsInspectorContribution({
                      artifact,
                      revision: prefs.artifactRevision ?? artifact.revision,
                      client,
                      commentDiscussions: {
                        controller: commentDiscussions.controller,
                        enabled: commentDiscussions.enabled,
                        version: commentDiscussions.controller.version,
                        unread: commentDiscussions.unread,
                        openItem: commentDiscussions.openItem,
                      },
                      objectAnnotations: {
                        result: annotationResult,
                        items: annotations,
                        authorName: (actantId) => actorName(state, actantId),
                      },
                      marksRefreshKey,
                      onJumpToMark: (markId) => markJumpRef.current?.(markId),
                      unreadCount: commentDiscussions.marks.marks.filter(
                        (mark) => {
                          const quote = mark.quote as
                            | {
                                source?: {
                                  kind?: string;
                                  artifactId?: string;
                                };
                              }
                            | undefined;
                          return (
                            mark.unread &&
                            quote?.source?.kind === "artifact" &&
                            quote.source.artifactId === artifact.id
                          );
                        },
                      ).length,
                    })
                  : genericCognitiveAppId &&
                      cognitiveInspectorPanel &&
                      genericInspectorOwner === `app:${genericCognitiveAppId}`
                    ? createCognitiveInspectorContribution({
                        appId: genericCognitiveAppId,
                        panel: cognitiveInspectorPanel,
                        onAction: (actionId, itemId) =>
                          cognitiveInspectorActionRef.current?.(
                            actionId,
                            itemId,
                          ),
                      })
                    : inspectorOwner.document
                      ? retainedAnnotationsContribution({
                          artifact: inspectorOwner.document,
                          revision: inspectorOwner.revision ?? inspectorOwner.document.revision,
                          client, authorName: (id) => actorName(state, id),
                        })
                      : codeAppForeground
                        ? createCodeInspectorContribution({ controller: codeWorkspace })
                        : null
              }
              directoryManager={
                canAuthorizeDirectories ? (
                  <AgentDirectories
                    variant="settings"
                    key={`inspector:${client.boot!.csrfToken}:${directoryScope}`}
                    projectId={(codeProject ?? project).id}
                    conversationId={conversationId}
                    identity={client.boot!.csrfToken}
                    previewTarget={null}
                    disabled={
                      sending || !client.online || !!draft.continuation
                    }
                    onSelecting={inputTools.directorySelectingChanged}
                    onState={setDirectoryState}
                    onError={inputTools.attachmentError}
                  />
                ) : undefined
              }
              onDirectories={() => {
                if (rightInspector.mode === "overlay") closeInspector();
                showInput();
              }}
              activity={(navigation, openApproval) => (
                <ExecutionSidebar
                  embedded
                  toolStream={stream}
                  headerLeading={navigation}
                  key={
                    activityScope.threadId ??
                    activityScope.inputId ??
                    "overview"
                  }
                  client={client}
                  scope={activityScope}
                  viewOptions={inspectorViewOptions}
                  layout={rightInspector}
                  onResize={resizeInspector}
                  onClose={closeInspector}
                  onSelect={subjectInspector.selectExecution}
                  onApproval={openApproval}
                  onReply={openQuestion}
                  onSupplement={
                    client.boot!.capabilities.directedInput
                      ? supplementOrReply
                      : undefined
                  }
                  onOpen={openUser}
                  onOpenScript={openScript}
                  compactRecent={prefs.activityListCompact === true}
                  onToggleCompactRecent={() =>
                    prefer({
                      activityListCompact: !(prefs.activityListCompact === true),
                    })
                  }
                  onRefresh={async () => {
                    await client.refresh({ refreshActivity: true });
                  }}
                  leading={
                    <SubjectObjectives
                      client={client}
                      scope={
                        activityScope.inputId || activityScope.threadId
                          ? activityScope
                          : undefined
                      }
                      onSelect={subjectInspector.selectExecution}
                      onReply={openQuestion}
                      onReplyObjective={(goal, threads) => {
                        if (rightInspector.mode === "overlay") closeInspector();
                        showInput();
                        questionDialogs.current?.openObjective(goal, threads);
                      }}
                      onSupplement={
                        client.boot!.capabilities.directedInput
                          ? supplementOrReply
                          : undefined
                      }
                    />
                  }
                />
              )}
            />
          )}
        {understandingOpen && (
          <Suspense fallback={null}>
            <UnderstandingPanel
            client={client}
            viewOptions={inspectorViewOptions}
            layout={rightInspector}
            onResize={resizeInspector}
            projectId={project.id}
            onOpen={openUser}
            onCompose={(body) => {
              setDraft(contextKey, {
                ...draft,
                body: [draft.body.trimEnd(), body].filter(Boolean).join("\n\n"),
                annotation: false,
                taskResult: undefined,
                intent: undefined,
              });
              if (rightInspector.mode === "overlay")
                setUnderstandingOpen(false);
              showInput();
            }}
            onClose={closeInspector}
          />
          </Suspense>
        )}
      </div>
      {(() => {
        // Keep AST-verified importImage declaration referenced after removing dead file input.
        void importImage;
        return null;
      })()}
      {creating && creating !== "document" && (
        <Suspense fallback={null}>
          <CreateDialog
            kind={creating}
            projectId={project.id}
            client={client}
            onClose={() => setCreating(null)}
            prepareCreated={
              creating === "project" ? prepareCreatedProject : undefined
            }
            onCreated={(id, kind) => {
              setCreating(null);
              if (kind !== "project") void openObject(project.id, id);
            }}
          />
        </Suspense>
      )}
      {creatingProject && (
        <CreateProjectDialog
          client={client}
          onClose={() => setCreatingProject(false)}
          prepareCreated={prepareCreatedProject}
          onNotice={setNotice}
          onCreated={() => {
            setCreatingProject(false);
          }}
        />
      )}
      {associationPrompt && (
        <ProjectAssociationDialog
          client={client}
          state={state}
          request={associationPrompt.request}
          onDone={(outcome) => {
            const finish = associationPrompt.resolve;
            setAssociationPrompt(null);
            finish(outcome);
          }}
        />
      )}
      {projectAction && (
        <ProjectActionDialog
          key={`${projectAction.project.id}:${projectAction.action}`}
          {...projectAction}
          client={client}
          onClose={() => setProjectAction(null)}
          onSaved={(id, action) => {
            setProjectAction(null);
            if (
              (action === "archive" || action === "delete") &&
              project.id === id
            )
              navigate("projects");
          }}
        />
      )}
      {connectionOpen && (
        <Suspense fallback={null}>
          <ConnectionDetails
            client={client}
            onClose={() => setConnectionOpen(false)}
          />
        </Suspense>
      )}
      {cognitiveChoice &&
        cognitiveChoice.scopeKey === cognitiveChoiceScopeKey && (
          <CognitiveApplicationPicker
            entries={inputCognitiveApplications.filter(
              (entry) =>
                !cognitiveChoice.entryKey ||
                entry.key === cognitiveChoice.entryKey,
            )}
            current={cognitiveInputTarget}
            disabledReason={cognitiveChoiceBlocked}
            onChoose={(target) =>
              chooseInputApplication(
                target,
                cognitiveChoice.scopeKey,
                cognitiveChoice.contextKey,
              )
            }
            onClear={
              cognitiveInputTarget
                ? () => {
                    chooseInputApplication(
                      null,
                      cognitiveChoice.scopeKey,
                      cognitiveChoice.contextKey,
                    );
                    setCognitiveChoice(null);
                  }
                : undefined
            }
            onClose={() => setCognitiveChoice(null)}
          />
        )}
      {cognitiveGuiChoice &&
        cognitiveGuiChoice.scopeKey === cognitiveChoiceScopeKey && (
          <CognitiveApplicationPicker
            purpose="view"
            entries={cognitiveApplications.filter(
              (entry) => entry.key === cognitiveGuiChoice.entryKey,
            )}
            onChoose={(target) =>
              void openCognitiveGui(target, cognitiveGuiChoice.scopeKey)
            }
            onClose={() => setCognitiveGuiChoice(null)}
          />
        )}
      {settingsSection !== null && (
        <Suspense fallback={null}>
          <SettingsDialog
            client={client}
            profile={profile}
            initialSection={settingsSection}
            composerPreferences={composerPreferences}
            prefs={prefs}
            onPreference={prefer}
            onAddExecutionNode={openAddExecutionNode}
            onOpenLocalUpload={
              typeof window !== "undefined" &&
              window.morphzDesktop?.cloud?.uploadPreflight
                ? () => setLocalUploadOpen(true)
                : undefined
            }
            onPreviewWelcome={
              typeof window !== "undefined" && window.morphzDesktop?.cloud
                ? () => setPreviewWelcomeOpen(true)
                : undefined
            }
            onStartTour={() => setTourOpen(true)}
            onOpenChannelConversation={openChannelConversation}
            onStartChannelOnboarding={(options) =>
              setChannelOnboarding(options ?? {})
            }
            onPurgedIds={(purgedIds) =>
              setArchiveUndo((current) =>
                current && purgedIds.includes(current.contentId) ? null : current,
              )
            }
            onClose={() => {
              const origin = settingsOriginRef.current;
              settingsOriginRef.current = null;
              setSettingsSection(null);
              if (origin) {
                queueMicrotask(() => {
                  if (document.querySelector("dialog[open]")) return;
                  const active = document.activeElement;
                  if (
                    active &&
                    active !== document.body &&
                    active !== document.documentElement
                  )
                    return;
                  if (!origin.isConnected) return;
                  const target = origin.getClientRects().length
                    ? origin
                    : (origin
                        .closest("details")
                        ?.querySelector<HTMLElement>("summary") ??
                      visibleProfileMenuTrigger(origin));
                  target?.focus({ preventScroll: true });
                });
              }
            }}
          />
        </Suspense>
      )}
      {channelOnboarding && (
        <Suspense fallback={null}>
          <ChannelOnboardingDialog
            open
            initialChannel={channelOnboarding.channel}
            initialAccount={channelOnboarding.account}
            onClose={() => setChannelOnboarding(null)}
            onAccountCreated={() => setChannelListVersion((v) => v + 1)}
            onCompleted={(account) => {
              setChannelListVersion((v) => v + 1);
              openChannelConversation(account);
              void client.refresh();
            }}
          />
        </Suspense>
      )}
      {addNodeDialogOpen && (
        <Suspense fallback={null}>
          <AddExecutionNodeDialog
            open
            mode={isCloudWorkspaceSurface ? "cloud" : "local"}
            onClose={() => setAddNodeDialogOpen(false)}
            onNodeChanged={() => invalidateExecutionTargetsCache()}
          />
        </Suspense>
      )}
      {localUploadOpen && (
        <Suspense fallback={null}>
          <LocalAgentUploadDialog
            open
            onClose={() => setLocalUploadOpen(false)}
          />
        </Suspense>
      )}
      {speech &&
        (speech.modal || dictationSlot) &&
        speech.key === contextKey && (
          <Suspense fallback={null}>
            <SpeechDialog
              key={`${speech.key}:${speech.modal ? "transcription" : "dictation"}`}
              controls={speech.modal ? undefined : dictationControls}
              onRecording={speech.modal ? undefined : setSpeechRecording}
              inlineTarget={speech.modal ? undefined : dictationSlot!}
              transcriptLimit={30000 - draft.body.length - (draft.body ? 1 : 0)}
              onTranscript={
                speech.modal ? undefined : inputTools.transcriptChanged
              }
              client={client}
              scope={speech.scope}
              title={speech.title}
              onClose={closeSpeech}
              onInsert={inputTools.transcriptInserted}
              onNotice={setNotice}
            />
          </Suspense>
        )}
      {client.boot && <ComputerStage key={client.boot.csrfToken} identity={client.boot.csrfToken} client={client} accent={prefs.accent} />}
      <UserInputDialogHost
        client={client}
        ref={questionDialogs}
        container={questionComposerSlot}
        onEngage={showInput}
        onRelease={() =>
          requestAnimationFrame(() =>
            input.current?.focus({ preventScroll: true }),
          )
        }
      />
      {capture && (
        <Suspense fallback={null}>
          <CaptureDialog
            client={client}
            {...capture}
            onClose={inputTools.closeCapture}
            onAttach={inputTools.captureAttached}
            onSaved={inputTools.captureSaved}
          />
        </Suspense>
      )}
      {searchOpen && (
        <Suspense fallback={null}>
          <SearchDocuments
            client={client}
            onClose={() => setSearchOpen(false)}
            onOpen={openUser}
            onQuote={prepareSearchQuote}
          />
        </Suspense>
      )}
      {codeWorkspace.addProjectDialogOpen && (
        <Suspense fallback={null}>
          <CodeAddProjectDialog
            controller={codeWorkspace}
            availableProjects={codeAvailableProjects}
          />
        </Suspense>
      )}
      {ambientBackdropMode && (
        <CosmicButterflyBackdrop
          enabled
          variant={ambientBackdropMode}
          theme={ambientBackdropTheme ?? "dark"}
          butterflyScale={prefs.butterflyScale}
          backdropIntensity={prefs.backdropIntensity}
          reducedMotion={
            prefs.motion === "reduce" || ambientEnv.systemReducedMotion
          }
          suspended={splashActive}
        />
      )}
      {welcomeOpen && (
        <Suspense fallback={null}>
          <FirstLaunchWelcomeOverlay
            open
            cloudState={cloudState}
            preview={previewWelcomeOpen}
            isMacDesktop={
              typeof navigator !== "undefined" &&
              /Electron\//.test(navigator.userAgent) &&
              mac
            }
            enable3D={
              typeof window !== "undefined" && Boolean(window.morphzDesktop)
            }
            onChooseLocal={handleChooseLocalWelcome}
            onCompletedCloud={() => setPreviewWelcomeOpen(false)}
            onCancelPreview={() => setPreviewWelcomeOpen(false)}
          />
        </Suspense>
      )}
      {tourOpen && !welcomeOpen && (
        <Suspense fallback={null}>
          <ButterflyGuidedTour
            open
            theme={effectiveDark ? "dark" : "light"}
            onFinish={handleFinishTour}
          />
        </Suspense>
      )}
      {cloudLoginOpen && (
        <Suspense fallback={null}>
          <CloudLoginDialog
            open={cloudLoginOpen}
            state={cloudState}
            onClose={() => setCloudLoginOpen(false)}
          />
        </Suspense>
      )}
      <AppShortcutMenu
        menu={sidebarModeMenu}
        onClose={() => setSidebarModeMenu(null)}
      />
      <LibraryUndoToast
        notice={archiveUndo ? { kind: "archive", ...archiveUndo } : null}
        busy={archiveUndoBusy}
        onUndo={() => {
          if (!archiveUndo || archiveUndoBusy) return;
          setArchiveUndoBusy(true);
          void client
            .unarchiveContent({
              commandId: crypto.randomUUID(),
              contentId: archiveUndo.contentId,
              expectedRevision: archiveUndo.revision,
            })
            .then(() => setArchiveUndo(null))
            .catch((e) =>
              setNotice(
                e instanceof Error
                  ? e.message
                  : t("shell.notice.undoArchiveFailed"),
              ),
            )
            .finally(() => setArchiveUndoBusy(false));
        }}
        onDismiss={() => setArchiveUndo(null)}
      />
    </RoutineProvider>
    </div>
    </ResourceActionsProvider>
    </MonitorSource>,
  );
}
