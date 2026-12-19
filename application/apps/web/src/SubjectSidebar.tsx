import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  Activity,
  ArrowLeft,
  Blocks,
  BookOpen,
  Bookmark,
  ChevronRight,
  Clock3,
  FileText,
  FolderKey,
  Info,
  Layers,
  List,
  ListTree,
  MessageSquareText,
  Settings2,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Users,
  type LucideIcon,
} from "lucide-react";
import { BrandMark } from "./BrandMark.js";
import { InspectorPanel } from "./InspectorPanel.js";
import type { InspectorLayout } from "./inspector-layout.js";
import type { WorkspaceClient } from "./client.js";
import type { ConversationStream } from "../../../packages/core/src/live-conversation.js";
import { withLiveToolActivity } from "./execution-activity.js";
import type { ExecutionReadScope } from "../../../packages/core/src/execution.js";
import type { DirectoryState } from "./AgentDirectories.js";
import { ApprovalCard } from "./ApprovalCard.js";
import { SubjectSchedules } from "./SubjectSchedules.js";
import { subjectStatus, type SubjectView } from "./subject-sidebar-model.js";
import {
  isIntrinsicSubjectView,
  normalizeInspectorContribution,
  resolveActiveInspectorTab,
  type InspectorContributionIcon,
  type InspectorPanelContribution,
} from "./host/inspector-contributions.js";
import { ProfileEditor } from "./ProfileEditor.js";
import { PersistentDetails } from "./PersistentDetails.js";
import { ProfileAvatar } from "./ProfileAvatar.js";
import { Tooltip } from "./ui/Tooltip.js";
import type { ProfileController } from "./useProfile.js";
import { projectDisplayLabel } from "./project-display-label.js";
import {
  Badge,
  Button,
  TabsList,
  TabsTrigger,
} from "./components/ui/index.js";
import {
  subjectLogoState,
  type SubjectLogoState,
} from "./subject-sidebar-model.js";
import { t, useLocale } from "./i18n/index.js";

const intrinsicTabs = [
  { id: "activity", labelKey: "execution.subject.tabActivity", icon: List },
  {
    id: "permissions",
    labelKey: "execution.subject.tabPermissions",
    icon: ShieldCheck,
  },
  {
    id: "schedules",
    labelKey: "execution.subject.tabSchedules",
    icon: Clock3,
  },
  { id: "settings", labelKey: "execution.subject.tabSettings", icon: BrandMark },
] as const;

const CONTRIBUTION_ICONS: Record<InspectorContributionIcon, LucideIcon> = {
  activity: Activity,
  annotations: MessageSquareText,
  outline: ListTree,
  book: BookOpen,
  users: Users,
  sparkles: Sparkles,
  layers: Layers,
  sliders: SlidersHorizontal,
  bookmark: Bookmark,
  "file-text": FileText,
  info: Info,
};

export function SubjectSidebar({
  client,
  toolStream,
  view,
  onView,
  layout,
  onResize,
  onClose,
  detail,
  onBack,
  activity,
  onInspect,
  onOpen,
  onModels,
  onConnection,
  directories,
  directoryScope,
  directoryAvailable,
  directorySupported = directoryAvailable,
  directoryManager,
  onDirectories,
  profile,
  allowMotion = true,
  presence,
  contribution,
  activeContributionId,
  onSelectContribution,
}: {
  client: WorkspaceClient;
  toolStream?: ConversationStream;
  view: SubjectView;
  onView(view: SubjectView): void;
  layout: InspectorLayout;
  onResize(width: number): void;
  onClose(): void;
  detail: boolean;
  onBack(): void;
  activity(
    navigation: ReactNode,
    openApproval: (fingerprint: string) => void,
  ): ReactNode;
  onInspect(scope: ExecutionReadScope): void;
  onOpen(id: string): void;
  onModels?: () => void;
  onConnection(): void;
  directories: DirectoryState;
  directoryScope: string;
  directoryAvailable: boolean;
  directorySupported?: boolean;
  directoryManager?: ReactNode;
  onDirectories(): void;
  profile?: ProfileController;
  allowMotion?: boolean;
  presence?: SubjectLogoState;
  contribution?: InspectorPanelContribution | null;
  activeContributionId?: string | null;
  onSelectContribution?: (id: string | null) => void;
}) {
  useLocale();
  const appPanel = normalizeInspectorContribution(contribution);
  const requestedTabId = activeContributionId ?? view;
  const activeTabId = resolveActiveInspectorTab(requestedTabId, appPanel);
  const activeContribution =
    appPanel && appPanel.id === activeTabId ? appPanel : null;
  function selectTab(id: string) {
    if (isIntrinsicSubjectView(id)) {
      onSelectContribution?.(null);
      onView(id);
      return;
    }
    if (id === "annotations" || id === "monitor") {
      onSelectContribution?.(null);
      onView(id);
      return;
    }
    onSelectContribution?.(id);
  }
  const [activityPageLoading, setActivityPageLoading] = useState(false);
  const [activityPageError, setActivityPageError] = useState("");
  const [approvalPageLoading, setApprovalPageLoading] = useState(false);
  const [approvalPageError, setApprovalPageError] = useState("");
  const [approvalNotice, setApprovalNotice] = useState("");
  const [managingDirectories, setManagingDirectories] = useState(false);
  const pendingApprovalFocus = useRef<string | null>(null);
  useEffect(() => {
    setManagingDirectories(false);
  }, [directoryScope, activeTabId]);
  const permissionsPanel = useRef<HTMLElement>(null);
  const bar = useRef<HTMLDivElement>(null),
    boot = client.boot!,
    runtime = boot.runtime;
  const subject = boot.workspace.actants.find(
    (actor) => actor.kind === "agent",
  );
  // Only the mounted Activity surface (both list and thread detail) owns
  // retained-history reads. Keep this read owner through ordinary renders and
  // do not fetch for a hidden tab.
  const visibleReader = useRef(client);
  visibleReader.current = client;
  const historyOwner = useRef("");
  const historyKey = `${boot.centerId}:${boot.principalId}:${runtime.activity?.historyVersion ?? 0}`;
  useEffect(() => {
    if (
      activeTabId !== "activity" ||
      !client.online ||
      !runtime.connected ||
      historyOwner.current === historyKey
    )
      return;
    historyOwner.current = historyKey;
    void visibleReader.current.refresh({ refreshActivity: true }).then(
      (ok) => {
        if (!ok && historyOwner.current === historyKey)
          historyOwner.current = "";
      },
      () => {
        if (historyOwner.current === historyKey) historyOwner.current = "";
      },
    );
  }, [activeTabId, client.online, runtime.connected, historyKey]);
  useEffect(() => {
    if (activeTabId !== "permissions") setApprovalNotice("");
  }, [activeTabId]);
  const attention = runtime.attention;
  useLayoutEffect(() => {
    if (activeTabId !== "permissions" || !pendingApprovalFocus.current) return;
    const fingerprint = pendingApprovalFocus.current;
    pendingApprovalFocus.current = null;
    const card = permissionsPanel.current?.querySelector<HTMLElement>(
      `[data-approval-fingerprint="${CSS.escape(fingerprint)}"]`,
    );
    card?.focus({ preventScroll: true });
    card?.scrollIntoView({ block: "start" });
  }, [activeTabId, view]);
  function openApproval(fingerprint: string) {
    pendingApprovalFocus.current = fingerprint;
    onSelectContribution?.(null);
    onView("permissions");
  }
  const pendingApprovals = attention?.approvals.length ?? 0;
  const approvalHint = pendingApprovals
    ? `${t("execution.subject.pendingApprovals", { count: pendingApprovals })}${attention?.available ? "" : t("execution.subject.statusUnverifiedSuffix")}`
    : "";
  const name =
    (profile?.snapshot?.agent.available && profile.snapshot.agent.enabled
      ? profile.snapshot.agent.data.name
      : undefined) ??
    subject?.name ??
    "Morphz";
  const logo = presence ?? subjectLogoState(runtime, client.online);
  const avatarState = logo.state === "unknown" ? "unavailable" : logo.state;
  const permissionsReady =
    directories.scope === directoryScope && directories.ready;
  const orderedTabIds = [
    ...(appPanel ? [appPanel.id] : []),
    ...intrinsicTabs.map((item) => item.id),
  ];
  const AppPanelIcon = appPanel ? CONTRIBUTION_ICONS[appPanel.icon] : null;

  return (
    <InspectorPanel
      className="subject-sidebar"
      label={t("execution.subject.panelLabel", { name })}
      focusOnMount={false}
      title={name}
      resizeLabel={t("execution.subject.resizeLabel")}
      layout={layout}
      onResize={onResize}
      onClose={onClose}
      headerContent={
        <TabsList
          unstyled
          className="subject-tabs"
          aria-label={t("execution.subject.tabsLabel")}
          ref={bar}
          onKeyDown={(event) => {
            if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key))
              return;
            event.preventDefault();
            const index = orderedTabIds.indexOf(activeTabId);
            const start = index === -1 ? 0 : index;
            const next =
              event.key === "Home"
                ? 0
                : event.key === "End"
                  ? orderedTabIds.length - 1
                  : (start +
                      (event.key === "ArrowLeft" ? -1 : 1) +
                      orderedTabIds.length) %
                    orderedTabIds.length;
            const nextId = orderedTabIds[next]!;
            selectTab(nextId);
            bar.current
              ?.querySelector<HTMLButtonElement>(`[data-view="${nextId}"]`)
              ?.focus();
          }}
        >
          {appPanel && AppPanelIcon && (
            <>
              <Tooltip label={appPanel.tooltip || appPanel.label}>
                <TabsTrigger
                  unstyled
                  data-view={appPanel.id}
                  data-contribution="app"
                  data-app-id={appPanel.appId}
                  id={`subject-tab-${appPanel.id}`}
                  active={activeTabId === appPanel.id}
                  aria-label={appPanel.label}
                  aria-controls={`subject-view-${appPanel.id}`}
                  onClick={() => selectTab(appPanel.id)}
                >
                  <AppPanelIcon />
                  {(appPanel.badgeCount ?? 0) > 0 && (
                    <span className="subject-tab-dot" aria-hidden="true" />
                  )}
                </TabsTrigger>
              </Tooltip>
              <span
                className="subject-tabs-divider"
                role="presentation"
                aria-hidden="true"
              />
            </>
          )}
          {intrinsicTabs.map(({ id, labelKey, icon: Icon }) => {
            const label = t(labelKey);
            const tabTitle =
              id === "activity"
                ? `${label} · ${subjectStatus(withLiveToolActivity(runtime, toolStream), client.online)}`
                : id === "permissions" && approvalHint
                  ? `${label} · ${approvalHint}`
                  : label;
            return (
              <Tooltip key={id} label={tabTitle}>
                <TabsTrigger
                  unstyled
                  data-view={id}
                  id={`subject-tab-${id}`}
                  active={activeTabId === id}
                  aria-label={label}
                  aria-description={
                    id === "permissions" ? approvalHint || undefined : undefined
                  }
                  aria-controls={`subject-view-${id}`}
                  onClick={() => selectTab(id)}
                >
                  {id === "settings" && profile ? (
                    <ProfileAvatar
                      name={name}
                      size={18}
                      src={profile.media.agent?.poster}
                      state="idle"
                      allowMotion={false}
                    />
                  ) : (
                    <Icon />
                  )}
                  {id === "permissions" && pendingApprovals > 0 && (
                    <Badge
                      unstyled
                      className="subject-approval-count"
                      aria-hidden="true"
                    >
                      {pendingApprovals > 99 ? "99+" : pendingApprovals}
                    </Badge>
                  )}
                </TabsTrigger>
              </Tooltip>
            );
          })}
        </TabsList>
      }
    >
      <div
        role="tabpanel"
        id={`subject-view-${activeTabId}`}
        aria-labelledby={`subject-tab-${activeTabId}`}
        className="subject-content"
      >
        {activeContribution ? (
          activeContribution.render()
        ) : (
          <>
            {activeTabId === "activity" &&
              activity(
                detail ? (
                  <Button
                    unstyled
                    className="subject-back"
                    aria-label={t("execution.subject.backToActivity")}
                    onClick={onBack}
                  >
                    <ArrowLeft />
                    {t("execution.subject.tabActivity")}
                  </Button>
                ) : null,
                openApproval,
              )}
            {activeTabId === "activity" &&
              !detail &&
              client.activityPage?.hasMore && (
          <div className="subject-section">
            <Button
              variant="outline"
              size="sm"
              className="outline-button"
              data-size="sm"
              disabled={
                activityPageLoading || !client.online || !runtime.connected
              }
              aria-busy={activityPageLoading}
              onClick={() => {
                setActivityPageLoading(true);
                const cursor = activityPageError
                  ? undefined
                  : (client.activityPage?.nextCursor ?? undefined);
                setActivityPageError("");
                void client
                  .refresh({
                    refreshActivity: true,
                    ...(cursor ? { activityCursor: cursor } : {}),
                  })
                  .catch((error) =>
                    setActivityPageError(
                      error instanceof Error
                        ? error.message
                        : t("execution.subject.loadActivityError"),
                    ),
                  )
                  .finally(() => setActivityPageLoading(false));
              }}
            >
              {activityPageLoading
                ? t("execution.subject.loading")
                : activityPageError
                  ? t("execution.subject.reloadActivity")
                  : client.activityPage.retry
                    ? t("execution.subject.retryLoad")
                    : t("execution.subject.loadMoreActivity")}
            </Button>
            {activityPageError && (
              <p role="alert" className="muted">
                {activityPageError}
              </p>
            )}
          </div>
        )}
        {activeTabId === "permissions" && (
          <section className="subject-section" ref={permissionsPanel}>
            <h3>{t("execution.subject.tabPermissions")}</h3>
            {approvalNotice && <p role="status">{approvalNotice}</p>}
            {(!client.online ||
              !runtime.connected ||
              !attention?.available) && (
              <div className="subject-permissions-offline">
                <p className="muted">
                  {t("execution.subject.permissionsUnverified")}
                </p>
                {onConnection && (
                  <Button
                    variant="secondary"
                    size="sm"
                    type="button"
                    className="secondary-action"
                    onClick={onConnection}
                  >
                    {t("execution.subject.checkConnection")}
                  </Button>
                )}
              </div>
            )}
            {attention?.approvals.length ? (
              attention.approvals.map((entry) => (
                <ApprovalCard
                  key={entry.approval.fingerprint}
                  entry={entry}
                  client={client}
                  available={
                    client.online && runtime.connected && attention.available
                  }
                  origin={projectDisplayLabel(
                    boot.workspace.projects.find(
                      (p) => p.id === entry.scope.projectId,
                    ),
                  )}
                  onInspect={() => onInspect(entry.scope)}
                  onRecheckNotice={setApprovalNotice}
                />
              ))
            ) : client.online &&
              runtime.connected &&
              attention?.available &&
              !attention.hasMore ? (
              <p className="muted">
                {t("execution.subject.noPendingApprovals")}
              </p>
            ) : null}
            {attention?.hasMore && (
              <Button
                variant="outline"
                size="sm"
                className="outline-button"
                data-size="sm"
                disabled={
                  approvalPageLoading || !client.online || !runtime.connected
                }
                aria-busy={approvalPageLoading}
                onClick={() => {
                  setApprovalPageLoading(true);
                  setApprovalPageError("");
                  void client
                    .refresh({ loadMoreApprovals: true })
                    .catch(() =>
                      setApprovalPageError(
                        t("execution.subject.loadApprovalsError"),
                      ),
                    )
                    .finally(() => setApprovalPageLoading(false));
                }}
              >
                {approvalPageLoading
                  ? t("execution.subject.loading")
                  : t("execution.subject.loadMoreApprovals")}
              </Button>
            )}
            {approvalPageError && (
              <p role="alert" className="muted">
                {approvalPageError}
              </p>
            )}
            {directorySupported && (
              <div className="subject-permissions">
                <h4>
                  <FolderKey />
                  {t("execution.subject.directoryPermissions")}
                </h4>
                {directoryAvailable ? (
                  <>
                    {permissionsReady ? (
                      directories.grants.length > 0 ? (
                        directories.grants.map((grant) => (
                          <p key={grant.grantId} title={grant.path}>
                            {grant.name}
                            <small>{t("execution.subject.readWrite")}</small>
                          </p>
                        ))
                      ) : (
                        <p className="muted">
                          {t("execution.subject.noExtraDirectories")}
                        </p>
                      )
                    ) : (
                      <p className="muted">
                        {t("execution.subject.checkingDirectories")}
                      </p>
                    )}
                    <Button
                      variant="secondary"
                      size="sm"
                      aria-expanded={directoryManager ? managingDirectories : undefined}
                      onClick={() => {
                        if (directoryManager)
                          setManagingDirectories((open) => !open);
                        else onDirectories();
                      }}
                    >
                      {directoryManager && managingDirectories
                        ? t("execution.subject.hideDirectoryManager")
                        : t("execution.subject.manageDirectories")}
                    </Button>
                    {directoryManager && managingDirectories && (
                      <div className="subject-directory-manager">
                        {directoryManager}
                      </div>
                    )}
                  </>
                ) : (
                  <p className="muted">
                    {t("execution.subject.directoryInactiveHint")}
                  </p>
                )}
              </div>
            )}
          </section>
        )}
        {activeTabId === "schedules" && (
          <SubjectSchedules
            client={client}
            onOpen={onOpen}
            onInspect={onInspect}
          />
        )}
        {activeTabId === "settings" && (
          <section className="subject-section subject-settings">
            {!profile && <h3>{t("execution.subject.tabSettings")}</h3>}
            {profile && (
              <ProfileEditor
                key={profile.scope}
                profile={profile}
                subject="agent"
                state={avatarState}
                stateLabel={logo.label}
                allowMotion={allowMotion}
              />
            )}
            <PersistentDetails
              className="subject-settings-system"
              storageScope={
                client.boot
                  ? `${client.boot.centerId}:${client.boot.principalId}`
                  : undefined
              }
              preferenceKey="subject:capabilities"
            >
              <summary>
                <h4>{t("execution.subject.capabilitiesAndConnection")}</h4>
                <ChevronRight size={14} aria-hidden="true" />
              </summary>
              <div className="subject-settings-group">
                <dl>
                  {!profile && (
                    <>
                      <dt>{t("execution.subject.nameLabel")}</dt>
                      <dd>{subject?.name ?? "Morphz"}</dd>
                    </>
                  )}
                  <dt>{t("execution.subject.defaultModel")}</dt>
                  <dd title={runtime.model || t("execution.subject.notConfigured")}>
                    {runtime.model || t("execution.subject.notConfigured")}
                  </dd>
                </dl>
                {onModels && (
                  <Button unstyled onClick={onModels}>
                    <Settings2 />
                    <span>{t("execution.subject.modelsAndAccounts")}</span>
                    <ChevronRight className="subject-settings-chevron" />
                  </Button>
                )}
                <Button unstyled onClick={onConnection}>
                  <SlidersHorizontal />
                  <span>{t("execution.subject.agentConnection")}</span>
                  <ChevronRight className="subject-settings-chevron" />
                </Button>
                {runtime.harnesses?.length ||
                runtime.retainedHarnesses?.length ? (
                  <PersistentDetails
                    storageScope={
                      client.boot
                        ? `${client.boot.centerId}:${client.boot.principalId}`
                        : undefined
                    }
                    preferenceKey="subject:installed-harnesses"
                    className="subject-harnesses"
                  >
                    <summary>
                      <Blocks />
                      <span>{t("execution.subject.installedHarnesses")}</span>
                      <ChevronRight className="subject-settings-chevron" />
                    </summary>
                    {runtime.harnesses?.map((h) => (
                      <p key={`${h.id}:${h.version}`}>
                        <span title={h.id}>{h.title || h.id}</span>
                        <small>{h.version}</small>
                      </p>
                    ))}
                    {runtime.retainedHarnesses?.length ? (
                      <div className="subject-harness-retained">
                        <span className="subject-harness-retained-label">
                          {t("execution.subject.retainedHarnesses")}
                        </span>
                        {runtime.retainedHarnesses.map((h) => (
                          <p key={`${h.id}:${h.version}`}>
                            <span title={h.id}>{h.title || h.id}</span>
                            <small>{h.version}</small>
                          </p>
                        ))}
                      </div>
                    ) : null}
                  </PersistentDetails>
                ) : null}
              </div>
            </PersistentDetails>
          </section>
        )}
          </>
        )}
      </div>
    </InspectorPanel>
  );
}
