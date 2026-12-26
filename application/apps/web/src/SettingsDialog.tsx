import type { ComposerPreferences } from "./useComposerPreferences.js";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ExternalLink, Search, X } from "lucide-react";
import { ProfileEditor } from "./ProfileEditor.js";
import type {
  ChannelAccountView,
  ChannelKind,
} from "../../../packages/core/src/channels.js";
import type { ConnectionDetails as ConnectionDetailsData } from "../../../packages/core/src/connection.js";
import { SettingsChannelsSection } from "./channels/SettingsChannelsSection.js";
import type { ProfileController } from "./useProfile.js";
import type { WorkspaceClient } from "./client.js";
import { ModelSettings } from "./ModelSettings.js";
import { ConnectionSettings } from "./ConnectionDetails.js";
import { NotificationPreferences } from "./Notifications.js";
import { WebSearchSettings } from "./WebSearchSettings.js";
import { visibleProfileMenuTrigger } from "./profile-menu-focus.js";
import { AppearanceChoices } from "./AppearanceControls.js";
import { CloudWorkspaceSettings } from "./CloudWorkspaceSettings.js";
import { ExecutionNodesSettings } from "./features/settings/ExecutionNodesSettings.js";
import { PrincipalAuthoritySettings } from "./features/settings/PrincipalAuthoritySettings.js";
import { StorageCleanupPanel } from "./features/settings/StorageCleanupPanel.js";
import { MobilePairingSettings } from "./features/settings/MobilePairingSettings.js";
import { DesktopUpdateSettings } from "./features/settings/DesktopUpdateSettings.js";
import {
  SettingsGroup,
  SettingsInlineBanner,
  SettingsPageHeader,
  SettingsRow,
  SettingsSegmented,
} from "./features/settings/SettingsPrimitives.js";
import {
  ALL_SETTINGS_NAV_ITEMS,
  SETTINGS_GROUP_ORDER,
  buildSettingsSearchEntries,
  filterSettingsSearchEntries,
  resolveSettingsTarget,
  type CanonicalSettingsSection,
  type SettingsSection,
} from "./features/settings/settings-navigation.js";
import { useShowDesktopCloudEntry } from "./desktop-cloud-entry.js";
import { EXPERIMENTAL_APPS_INFO } from "./experimental-applications.js";
import { SendModeIcon } from "./ComposerSendButton.js";
import {
  defaultSendBindings,
  rebindSendGesture,
  sendGestures,
  type InterfacePreferences,
  type SendGesture,
} from "./interface-preferences.js";
import {
  Badge,
  Button,
  Dialog,
  DialogClose,
  DialogHeader,
  DialogTitle,
  Input,
  Select,
  Switch,
} from "./components/ui/index.js";
import { setLocale, t, useI18n, useLocale, type AppLocale } from "./i18n/index.js";

export type { SettingsSection };

export function SettingsDialog({
  client,
  initialSection,
  prefs,
  onPreference,
  onClose,
  profile,
  onAddExecutionNode,
  onOpenLocalUpload,
  onPreviewWelcome,
  onStartTour,
  composerPreferences,
  onOpenChannelConversation,
  onStartChannelOnboarding,
  onPurgedIds,
}: {
  client: WorkspaceClient;
  initialSection?: SettingsSection;
  prefs: InterfacePreferences;
  onPreference: (update: Partial<InterfacePreferences>) => void;
  onClose: () => void;
  profile?: ProfileController;
  onAddExecutionNode?: () => void;
  onOpenLocalUpload?: () => void;
  onPreviewWelcome?: () => void;
  onStartTour?: () => void;
  composerPreferences?: ComposerPreferences;
  onOpenChannelConversation?: (account: ChannelAccountView) => void;
  onStartChannelOnboarding?: (options?: {
    channel?: ChannelKind;
    account?: ChannelAccountView;
  }) => void;
  onPurgedIds?: (purgedIds: string[]) => void;
}) {
  const { locale } = useI18n();
  const activeLocale: AppLocale = prefs.locale ?? locale;
  const [showCloudEntry, setShowCloudEntry] = useShowDesktopCloudEntry();

  const hasBrowser =
    typeof window !== "undefined" && Boolean(window.morphzDesktop?.browser?.agentAccess);
  const hasWebSearch = Boolean(client.boot?.capabilities.webSearchSettings);
  const hasCapabilities = hasBrowser || hasWebSearch;
  const desktopCloudBridge =
    typeof window !== "undefined" ? window.morphzDesktop?.cloud : undefined;
  const hasDesktopCloud = Boolean(desktopCloudBridge);
  const [cloudLockedToArgs, setCloudLockedToArgs] = useState(false);

  useEffect(() => {
    if (!desktopCloudBridge) {
      setCloudLockedToArgs(false);
      return;
    }
    let alive = true;
    void desktopCloudBridge
      .state()
      .then((initial) => {
        if (alive) setCloudLockedToArgs(Boolean(initial?.lockedToArgs));
      })
      .catch(() => {});
    const unsubscribe = desktopCloudBridge.onState((next) => {
      if (alive) setCloudLockedToArgs(Boolean(next?.lockedToArgs));
    });
    return () => {
      alive = false;
      unsubscribe();
    };
  }, [desktopCloudBridge]);

  const showDesktopCloudEntrySetting = hasDesktopCloud && !cloudLockedToArgs;
  const isCloudWorkspace = Boolean(client.boot?.capabilities.cloudWorkspaceProjection);
  const hasLocalEdge =
    !isCloudWorkspace &&
    typeof window !== "undefined" &&
    Boolean(window.morphzDesktop?.localEdge) &&
    Boolean(client.boot?.capabilities.runtime);
  const hasLocalMobile =
    !isCloudWorkspace &&
    typeof window !== "undefined" &&
    Boolean(window.morphzDesktop?.localMobile);
  const canManageDevices = hasLocalEdge || hasDesktopCloud || isCloudWorkspace;
  const canShowCloud = hasDesktopCloud || isCloudWorkspace;
  const hasOnboarding = Boolean(onPreviewWelcome || onStartTour);

  const availableItems = useMemo(
    () =>
      ALL_SETTINGS_NAV_ITEMS.filter((item) => {
        switch (item.id) {
          case "profile":
            return Boolean(profile);
          case "models":
            return Boolean(client.boot?.capabilities.modelSettings);
          case "capabilities":
            return hasCapabilities;
          case "mobile":
            return hasLocalMobile;
          case "devices":
            return canManageDevices;
          case "cloud":
            return canShowCloud;
          default:
            return true;
        }
      }),
    [
      profile,
      client.boot?.capabilities.modelSettings,
      hasCapabilities,
      hasLocalMobile,
      canManageDevices,
      canShowCloud,
    ],
  );
  const availableSet = useMemo(
    () => new Set<CanonicalSettingsSection>(availableItems.map((item) => item.id)),
    [availableItems],
  );

  const resolvedInitial = resolveSettingsTarget(initialSection);
  const firstSection: CanonicalSettingsSection = availableSet.has(resolvedInitial.section)
    ? resolvedInitial.section
    : (availableItems[0]?.id ?? "general");

  const [active, setActive] = useState<CanonicalSettingsSection>(firstSection);
  const [visited, setVisited] = useState<CanonicalSettingsSection[]>([firstSection]);
  const [searchQuery, setSearchQuery] = useState("");
  const [highlightedAnchor, setHighlightedAnchor] = useState<string | null>(
    resolvedInitial.anchor ?? null,
  );
  const [connectionDetails, setConnectionDetails] = useState<ConnectionDetailsData | null>(null);

  const [modelBusy, setModelBusy] = useState(false);
  const [connectionBusy, setConnectionBusy] = useState(false);
  const [devicesBusy, setDevicesBusy] = useState(false);
  const [notificationBusy, setNotificationBusy] = useState(false);
  const [channelsBusy, setChannelsBusy] = useState(false);
  const [mobileBusy, setMobileBusy] = useState(false);
  const [cloudBusy, setCloudBusy] = useState(false);
  const [webSearchBusy, setWebSearchBusy] = useState(false);
  const [storageBusy, setStorageBusy] = useState(false);
  const [, setHumanProfileBusy] = useState(false);
  const [, setAgentProfileBusy] = useState(false);

  const busy =
    modelBusy ||
    connectionBusy ||
    devicesBusy ||
    notificationBusy ||
    channelsBusy ||
    mobileBusy ||
    cloudBusy ||
    webSearchBusy ||
    storageBusy;

  const content = useRef<HTMLDivElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const highlightTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const titleId = useId();
  const hasPendingAnchor = useRef(Boolean(resolvedInitial.anchor));

  const searchEntries = useMemo(
    () =>
      buildSettingsSearchEntries({
        availableSections: availableSet,
        hasCloudEntryToggle: hasDesktopCloud,
        hasOnboarding,
        hasComposerSync: Boolean(composerPreferences),
        hasBrowser,
        hasWebSearch,
        hasDeveloperTools: true,
      }),
    [
      availableSet,
      hasDesktopCloud,
      hasOnboarding,
      composerPreferences,
      hasBrowser,
      hasWebSearch,
      locale,
    ],
  );
  const searchMatches = useMemo(
    () => filterSettingsSearchEntries(searchEntries, searchQuery),
    [searchEntries, searchQuery],
  );

  useEffect(
    () => () => {
      if (highlightTimer.current) clearTimeout(highlightTimer.current);
    },
    [],
  );

  useLayoutEffect(() => {
    if (!content.current) return;
    if (!hasPendingAnchor.current) {
      content.current.scrollTop = 0;
    }
  }, [active]);

  useEffect(() => {
    if (!highlightedAnchor) return;
    const frame = requestAnimationFrame(() => {
      const target = content.current?.querySelector<HTMLElement>(
        `#${CSS.escape(highlightedAnchor)}`,
      );
      if (target) {
        target.scrollIntoView({
          block: "nearest",
          behavior: prefs.motion === "reduce" ? "auto" : "smooth",
        });
      }
      hasPendingAnchor.current = false;
    });
    if (highlightTimer.current) clearTimeout(highlightTimer.current);
    highlightTimer.current = setTimeout(() => {
      setHighlightedAnchor(null);
      highlightTimer.current = null;
    }, 1400);
    return () => cancelAnimationFrame(frame);
  }, [active, highlightedAnchor, prefs.motion]);

  function select(section: CanonicalSettingsSection, anchor?: string) {
    if (busy) return;
    hasPendingAnchor.current = Boolean(anchor);
    setVisited((previous) => (previous.includes(section) ? previous : [...previous, section]));
    setActive(section);
    if (anchor) {
      setHighlightedAnchor(anchor);
    } else {
      setHighlightedAnchor(null);
    }
  }

  const modifier = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘" : "Ctrl";
  const option = modifier === "⌘" ? "Option" : "Alt";
  const bindings = prefs.sendBindings ?? defaultSendBindings;
  const gestureLabels = {
    primary: prefs.sendShortcut === "enter" ? "Enter" : `${modifier} + Enter`,
    option: `${option} + Enter`,
    modifier:
      prefs.sendShortcut === "enter" ? `${modifier} + Enter` : `${modifier} + Shift + Enter`,
  };

  let dashboardUrl: string | null = null;
  if (connectionDetails?.state === "connected" && connectionDetails.endpoint) {
    try {
      const parsed = new URL(connectionDetails.endpoint);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        dashboardUrl = parsed.origin;
      }
    } catch {
      dashboardUrl = null;
    }
  }

  return (
    <Dialog
      className="settings-dialog"
      aria-labelledby={titleId}
      initialFocus={closeButton}
      fallbackFocus={visibleProfileMenuTrigger}
      busy={busy}
      onClose={onClose}
      size="xl"
    >
      <DialogHeader>
        <DialogTitle id={titleId}>{t("settings.dialog.title")}</DialogTitle>
        <DialogClose
          ref={closeButton}
          aria-label={t("settings.dialog.closeAria")}
          disabled={busy}
          onClick={onClose}
        />
      </DialogHeader>
      <div className="settings-layout">
        <aside className="settings-sidebar">
          <div className="settings-search">
            <Search size={14} className="settings-search-icon" aria-hidden="true" />
            <Input
              type="search"
              className="settings-search-input pl-8 pr-9 [@media(pointer:coarse)]:h-9 [@media(pointer:coarse)]:text-[14px]"
              aria-label={t("settings.search.aria")}
              placeholder={t("settings.search.placeholder")}
              value={searchQuery}
              disabled={busy}
              onChange={(event) => setSearchQuery(event.target.value)}
            />
            {searchQuery && (
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                className="settings-search-clear"
                aria-label={t("settings.search.clearAria")}
                onClick={() => setSearchQuery("")}
              >
                <X size={12} aria-hidden="true" />
              </Button>
            )}
          </div>
          {searchQuery.trim() ? (
            <div
              className="settings-search-results"
              role="region"
              aria-label={t("settings.search.resultsAria")}
            >
              {!searchMatches.length ? (
                <p className="settings-search-empty">{t("settings.search.empty")}</p>
              ) : (
                searchMatches.map((entry) => (
                  <Button
                    key={entry.id}
                    type="button"
                    variant="ghost"
                    className="settings-search-result h-auto min-h-0 flex-col items-stretch justify-start whitespace-normal py-2 px-2.5 text-left gap-1"
                    disabled={busy}
                    onClick={() => {
                      setSearchQuery("");
                      select(entry.section, entry.anchor);
                    }}
                  >
                    <span className="settings-search-result-top">
                      <strong>{entry.title}</strong>
                      <Badge variant="outline">{entry.sectionLabel}</Badge>
                    </span>
                    <span className="settings-search-result-desc">{entry.description}</span>
                  </Button>
                ))
              )}
            </div>
          ) : (
            <nav
              className="settings-navigation"
              aria-label={t("settings.dialog.navAria")}
              onKeyDown={(event) => {
                if (
                  ![
                    "ArrowDown",
                    "ArrowUp",
                    "ArrowLeft",
                    "ArrowRight",
                    "Home",
                    "End",
                  ].includes(event.key)
                )
                  return;
                event.preventDefault();
                const buttons = [
                  ...event.currentTarget.querySelectorAll<HTMLButtonElement>(
                    "button:not(:disabled)",
                  ),
                ];
                const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
                const next =
                  event.key === "Home"
                    ? 0
                    : event.key === "End"
                      ? buttons.length - 1
                      : (index +
                          (["ArrowDown", "ArrowRight"].includes(event.key) ? 1 : -1) +
                          buttons.length) %
                        buttons.length;
                buttons[next]?.focus();
              }}
            >
              {SETTINGS_GROUP_ORDER.map((group) => {
                const items = availableItems.filter((item) => item.group === group.id);
                if (!items.length) return null;
                return (
                  <div className="settings-nav-group" key={group.id}>
                    <div className="settings-nav-group-label">{t(group.labelKey)}</div>
                    {items.map(({ id, labelKey, icon: Icon }) => {
                      const label = t(labelKey);
                      return (
                        <Button
                          unstyled
                          key={id}
                          className="settings-nav-item"
                          title={label}
                          aria-current={active === id ? "page" : undefined}
                          disabled={busy}
                          onClick={() => select(id)}
                        >
                          <Icon size={16} aria-hidden="true" />
                          <span>{label}</span>
                        </Button>
                      );
                    })}
                  </div>
                );
              })}
            </nav>
          )}
        </aside>
        <div className="settings-content" ref={content}>
          {visited.includes("general") && (
            <section
              hidden={active !== "general"}
              className="settings-stack"
              aria-label={t("settings.dialog.panelAria.general")}
            >
              <SettingsPageHeader
                title={t("settings.dialog.nav.general")}
                description={t("settings.dialog.general.desc")}
                scope="device"
              />
              <SettingsGroup
                id="settings-card-language"
                title={t("settings.dialog.general.languageGroup")}
                highlighted={highlightedAnchor === "settings-card-language"}
              >
                <SettingsRow
                  label={t("appearance.language")}
                  description={t("settings.dialog.general.languageDesc")}
                  control={
                    <SettingsSegmented
                      ariaLabel={t("appearance.language")}
                      value={activeLocale}
                      options={[
                        { value: "zh-CN", label: "简体中文" },
                        { value: "en", label: "English" },
                      ]}
                      onChange={(value) => {
                        setLocale(value);
                        onPreference({ locale: value });
                      }}
                    />
                  }
                />
              </SettingsGroup>
              <SettingsGroup
                id="settings-card-notifications"
                title={t("settings.dialog.general.notificationsGroup")}
                scope="account"
                highlighted={highlightedAnchor === "settings-card-notifications"}
              >
                <NotificationPreferences
                  embedded
                  client={client}
                  onBusy={setNotificationBusy}
                />
              </SettingsGroup>
              {(showDesktopCloudEntrySetting || hasOnboarding) && (
                <SettingsGroup
                  id="settings-card-interface"
                  title={t("settings.dialog.general.interfaceGroup")}
                  highlighted={highlightedAnchor === "settings-card-interface"}
                >
                  {showDesktopCloudEntrySetting && (
                    <SettingsRow
                      as="label"
                      label={t("settings.cloud.showSidebarEntry")}
                      description={t("settings.cloud.showSidebarEntryDesc")}
                      control={
                        <Switch
                          aria-label={t("settings.cloud.showSidebarEntry")}
                          checked={showCloudEntry}
                          onChange={(event) => setShowCloudEntry(event.target.checked)}
                        />
                      }
                    />
                  )}
                  {hasOnboarding && (
                    <SettingsRow
                      label={t("settings.dialog.appearance.onboarding")}
                      description={t("settings.dialog.appearance.onboardingDesc")}
                      control={
                        <div className="flex flex-wrap items-center gap-2">
                          {onPreviewWelcome && (
                            <Button
                              type="button"
                              variant="secondary"
                              size="sm"
                              onClick={() => {
                                onClose();
                                onPreviewWelcome();
                              }}
                            >
                              {t("settings.dialog.appearance.welcome")}
                            </Button>
                          )}
                          {onStartTour && (
                            <Button
                              type="button"
                              variant="secondary"
                              size="sm"
                              onClick={() => {
                                onClose();
                                onStartTour();
                              }}
                            >
                              {t("settings.dialog.appearance.tour")}
                            </Button>
                          )}
                        </div>
                      }
                    />
                  )}
                </SettingsGroup>
              )}
            </section>
          )}
          {visited.includes("appearance") && (
            <section
              hidden={active !== "appearance"}
              className="settings-stack appearance-settings"
              aria-label={t("settings.dialog.panelAria.appearance")}
            >
              <SettingsPageHeader
                title={t("settings.dialog.nav.appearance")}
                description={t("settings.dialog.appearance.desc")}
                scope="device"
              />
              <AppearanceChoices
                prefs={prefs}
                onPreference={onPreference}
                showBackdropHint
                includeLanguage={false}
                layout="settings"
                highlightedAnchor={highlightedAnchor}
              />
              <SettingsGroup
                id="settings-card-reading"
                title={t("settings.dialog.appearance.readingGroup")}
                highlighted={highlightedAnchor === "settings-card-reading"}
              >
                <SettingsRow
                  as="label"
                  label={t("settings.dialog.appearance.textSize")}
                  description={t("settings.dialog.appearance.textSizeDesc")}
                  control={
                    <Select
                      aria-label={t("settings.dialog.appearance.textSize")}
                      value={prefs.textSize}
                      onChange={(event) =>
                        onPreference({
                          textSize: event.target.value as InterfacePreferences["textSize"],
                        })
                      }
                    >
                      <option value="standard">
                        {t("settings.dialog.appearance.textSize.standard")}
                      </option>
                      <option value="large">
                        {t("settings.dialog.appearance.textSize.large")}
                      </option>
                      <option value="larger">
                        {t("settings.dialog.appearance.textSize.larger")}
                      </option>
                    </Select>
                  }
                />
                <div className="settings-row-embed">
                  <p className="reading-size-preview" data-size={prefs.textSize}>
                    {t("settings.dialog.appearance.textSizePreview")}
                  </p>
                </div>
                <SettingsRow
                  as="label"
                  label={t("settings.dialog.appearance.motion")}
                  description={t("settings.dialog.appearance.motionDesc")}
                  control={
                    <Select
                      aria-label={t("settings.dialog.appearance.motion")}
                      value={prefs.motion}
                      onChange={(event) =>
                        onPreference({
                          motion: event.target.value as InterfacePreferences["motion"],
                        })
                      }
                    >
                      <option value="system">
                        {t("settings.dialog.appearance.motion.system")}
                      </option>
                      <option value="reduce">
                        {t("settings.dialog.appearance.motion.reduce")}
                      </option>
                    </Select>
                  }
                />
              </SettingsGroup>
            </section>
          )}
          {visited.includes("input") && (
            <section
              hidden={active !== "input"}
              className="settings-stack"
              aria-label={t("settings.dialog.panelAria.input")}
            >
              <SettingsPageHeader
                title={t("settings.dialog.nav.input")}
                description={t("settings.dialog.input.desc")}
                scope="device"
              />
              <SettingsGroup
                id="settings-card-send"
                title={t("settings.search.input.send.title")}
                highlighted={highlightedAnchor === "settings-card-send"}
              >
                <SettingsRow
                  as="label"
                  label={t("settings.dialog.input.sendShortcut")}
                  description={
                    prefs.sendShortcut === "enter"
                      ? t("settings.dialog.input.sendShortcutEnterDesc")
                      : t("settings.dialog.input.sendShortcutModDesc", { modifier })
                  }
                  control={
                    <Select
                      aria-label={t("settings.dialog.input.sendShortcut")}
                      className="w-full sm:w-44"
                      value={prefs.sendShortcut}
                      onChange={(event) =>
                        onPreference({
                          sendShortcut: event.target
                            .value as InterfacePreferences["sendShortcut"],
                        })
                      }
                    >
                      <option value="enter">
                        {t("settings.dialog.input.sendOptionEnter")}
                      </option>
                      <option value="mod-enter">
                        {t("settings.dialog.input.sendOptionMod", { modifier })}
                      </option>
                    </Select>
                  }
                />
                <div className="settings-row-embed">
                  <div className="settings-row-label">
                    {t("settings.dialog.input.sendModesHeading")}
                  </div>
                  <p className="settings-description m-0 mt-0.5">
                    {t("settings.dialog.input.sendModesDesc", { option })}
                  </p>
                </div>
                {(
                  [
                    [
                      "interrupt",
                      t("settings.dialog.input.mode.interrupt.name"),
                      t("settings.dialog.input.mode.interrupt.detail"),
                    ],
                    [
                      "parallel",
                      t("settings.dialog.input.mode.parallel.name"),
                      t("settings.dialog.input.mode.parallel.detail"),
                    ],
                    [
                      "follow_up",
                      t("settings.dialog.input.mode.followUp.name"),
                      t("settings.dialog.input.mode.followUp.detail"),
                    ],
                  ] as const
                ).map(([mode, name, detail]) => (
                  <SettingsRow
                    key={mode}
                    as="label"
                    label={
                      <span className="inline-flex items-center gap-1.5 [&_svg]:size-4">
                        <SendModeIcon mode={mode} />
                        {name}
                      </span>
                    }
                    description={detail}
                    control={
                      <Select
                        aria-label={t("settings.dialog.input.modeShortcutAria", { name })}
                        className="w-full sm:w-44"
                        value={sendGestures.find((gesture) => bindings[gesture] === mode)}
                        onChange={(event) =>
                          onPreference({
                            sendBindings: rebindSendGesture(
                              bindings,
                              mode,
                              event.target.value as SendGesture,
                            ),
                          })
                        }
                      >
                        {sendGestures.map((gesture) => (
                          <option key={gesture} value={gesture}>
                            {gestureLabels[gesture]}
                          </option>
                        ))}
                      </Select>
                    }
                  />
                ))}
              </SettingsGroup>
              {composerPreferences && (
                <SettingsGroup
                  id="settings-card-sync"
                  title={t("settings.dialog.input.syncHeading")}
                  description={t("settings.dialog.input.syncDesc")}
                  scope="account"
                  highlighted={highlightedAnchor === "settings-card-sync"}
                >
                  {(
                    [
                      [
                        "inference",
                        t("settings.dialog.input.sync.inference"),
                        t("settings.dialog.input.sync.inferenceDesc"),
                      ],
                      [
                        "target",
                        t("settings.dialog.input.sync.target"),
                        t("settings.dialog.input.sync.targetDesc"),
                      ],
                      [
                        "approval",
                        t("settings.dialog.input.sync.approval"),
                        t("settings.dialog.input.sync.approvalDesc"),
                      ],
                    ] as const
                  ).map(([key, label, desc]) => (
                    <SettingsRow
                      key={key}
                      as="label"
                      label={label}
                      description={desc}
                      control={
                        <Switch
                          aria-label={label}
                          checked={composerPreferences.sync[key]}
                          disabled={
                            composerPreferences.saving ||
                            !client.online ||
                            (key === "approval" &&
                              !client.boot?.capabilities.requestApprovalSettings)
                          }
                          onChange={(event) =>
                            void composerPreferences.toggle(key, event.target.checked)
                          }
                        />
                      }
                    />
                  ))}
                  {composerPreferences.error && (
                    <div className="settings-row-embed">
                      <SettingsInlineBanner tone="error">
                        {composerPreferences.error}
                      </SettingsInlineBanner>
                    </div>
                  )}
                </SettingsGroup>
              )}
              <SettingsGroup
                id="settings-card-shortcuts"
                title={t("settings.dialog.input.shortcutsHeading")}
                highlighted={highlightedAnchor === "settings-card-shortcuts"}
              >
                <div className="settings-row-embed">
                  <dl className="settings-shortcuts">
                    <div>
                      <dt>{t("settings.dialog.input.shortcut.search")}</dt>
                      <dd>
                        <kbd>{modifier} K</kbd>
                      </dd>
                    </div>
                    <div>
                      <dt>{t("settings.dialog.input.shortcut.toggleComposer")}</dt>
                      <dd>
                        <kbd>{modifier} J</kbd>
                      </dd>
                    </div>
                    <div>
                      <dt>{t("settings.dialog.input.shortcut.find")}</dt>
                      <dd>
                        <kbd>{modifier} F</kbd>
                      </dd>
                    </div>
                    <div>
                      <dt>{t("settings.dialog.input.shortcut.toggleSidebar")}</dt>
                      <dd>
                        <kbd>{modifier} B</kbd>
                      </dd>
                    </div>
                    <div>
                      <dt>{t("settings.dialog.input.shortcut.openSettings")}</dt>
                      <dd>
                        <kbd>{modifier} ,</kbd>
                      </dd>
                    </div>
                    <div>
                      <dt>{t("settings.dialog.input.shortcut.dismiss")}</dt>
                      <dd>
                        <kbd>Esc</kbd>
                      </dd>
                    </div>
                  </dl>
                  <p className="settings-note">
                    {t("settings.dialog.input.shortcutsNote", { modifier })}
                  </p>
                </div>
              </SettingsGroup>
            </section>
          )}
          {profile && visited.includes("profile") && (
            <section
              hidden={active !== "profile"}
              className="settings-stack"
              aria-label={t("settings.dialog.panelAria.profile")}
            >
              <SettingsPageHeader
                title={t("settings.dialog.nav.profile")}
                description={t("settings.dialog.profile.desc")}
                scope="workspace"
              />
              <SettingsGroup
                id="settings-card-profile-human"
                title={t("settings.dialog.profile.humanGroup")}
                highlighted={highlightedAnchor === "settings-card-profile-human"}
              >
                <ProfileEditor
                  key={`${profile.scope}:human`}
                  subject="human"
                  variant="settings"
                  profile={profile}
                  allowMotion={prefs.motion !== "reduce"}
                  onBusy={setHumanProfileBusy}
                />
              </SettingsGroup>
              <SettingsGroup
                id="settings-card-profile-agent"
                title={t("settings.dialog.profile.agentGroup")}
                description={t("settings.dialog.profile.agentSyncNote")}
                highlighted={highlightedAnchor === "settings-card-profile-agent"}
              >
                <ProfileEditor
                  key={`${profile.scope}:agent`}
                  subject="agent"
                  variant="settings"
                  profile={profile}
                  allowMotion={prefs.motion !== "reduce"}
                  onBusy={setAgentProfileBusy}
                />
              </SettingsGroup>
            </section>
          )}
          {visited.includes("authority") && (
            <section
              hidden={active !== "authority"}
              className="settings-stack"
              aria-label={t("settings.dialog.panelAria.authority")}
            >
              <PrincipalAuthoritySettings
                client={client}
                active={active === "authority"}
              />
            </section>
          )}
          {visited.includes("models") && (
            <section
              className="settings-panel-fill"
              hidden={active !== "models"}
              aria-label={t("settings.dialog.panelAria.models")}
            >
              <ModelSettings
                embedded
                isCloudWorkspace={isCloudWorkspace}
                onChanged={() => void client.refresh()}
                onBusy={setModelBusy}
                exitLocked={busy}
                onClose={onClose}
                closeButton={closeButton}
              />
            </section>
          )}
          {hasCapabilities && active === "capabilities" && (
            <section
              className="settings-stack"
              aria-label={t("settings.dialog.panelAria.capabilities")}
            >
              <SettingsPageHeader
                title={t("settings.dialog.nav.capabilities")}
                description={t("settings.dialog.capabilities.desc")}
                scope="workspace"
              />
              {hasBrowser && client.boot && (
                <SettingsGroup
                  id="settings-card-browser"
                  title={t("settings.dialog.capabilities.browserGroup")}
                  scope="device"
                  highlighted={highlightedAnchor === "settings-card-browser"}
                >
                  <BrowserAccessSettings
                    key={client.boot.csrfToken}
                    generation={client.boot.csrfToken}
                  />
                </SettingsGroup>
              )}
              {hasWebSearch && client.boot && (
                <SettingsGroup
                  id="settings-card-web-search"
                  title={t("settings.dialog.capabilities.searchGroup")}
                  scope="workspace"
                  highlighted={highlightedAnchor === "settings-card-web-search"}
                >
                  <WebSearchSettings
                    embedded
                    key={`${client.boot.centerId}:${client.boot.principalId}:${client.boot.csrfToken}`}
                    identityGeneration={client.boot.csrfToken}
                    online={client.online}
                    onBusy={setWebSearchBusy}
                  />
                </SettingsGroup>
              )}
            </section>
          )}
          {visited.includes("channels") && (
            <div hidden={active !== "channels"}>
              <SettingsChannelsSection
                active={active === "channels"}
                revision={client.domainChangeRevisions.channels}
                onBusy={setChannelsBusy}
                onOpenConversation={(account) => {
                  onClose();
                  onOpenChannelConversation?.(account);
                }}
                onStartOnboarding={(options) => {
                  onClose();
                  onStartChannelOnboarding?.(options);
                }}
              />
            </div>
          )}
          {hasLocalMobile && visited.includes("mobile") && (
            <div hidden={active !== "mobile"}>
              <MobilePairingSettings
                active={active === "mobile"}
                onBusy={setMobileBusy}
              />
            </div>
          )}
          {canManageDevices && visited.includes("devices") && (
            <div hidden={active !== "devices"}>
              <ExecutionNodesSettings
                client={client}
                active={active === "devices"}
                onBusy={setDevicesBusy}
                onAddExecutionNode={onAddExecutionNode}
                onOpenCloud={canShowCloud ? () => select("cloud") : undefined}
              />
            </div>
          )}
          {canShowCloud && visited.includes("cloud") && (
            <div hidden={active !== "cloud"}>
              <CloudWorkspaceSettings
                client={client}
                active={active === "cloud"}
                onBusy={setCloudBusy}
                onOpenLocalUpload={
                  onOpenLocalUpload
                    ? () => {
                        onClose();
                        onOpenLocalUpload();
                      }
                    : undefined
                }
                onOpenDevices={canManageDevices ? () => select("devices") : undefined}
              />
            </div>
          )}
          {active === "storage" && (
            <StorageCleanupPanel
              client={client}
              onBusy={setStorageBusy}
              onPurgedIds={onPurgedIds}
            />
          )}
          {visited.includes("system") && (
            <section
              hidden={active !== "system"}
              className="settings-stack"
              aria-label={t("settings.dialog.panelAria.system")}
            >
              <SettingsPageHeader
                title={t("settings.dialog.nav.system")}
                description={t("settings.dialog.system.desc")}
              />
              {typeof window !== "undefined" && window.morphzDesktop?.updater && (
                <SettingsGroup
                  id="settings-card-updater"
                  title={t("settings.dialog.system.updaterGroup")}
                  scope="device"
                  highlighted={highlightedAnchor === "settings-card-updater"}
                >
                  <DesktopUpdateSettings />
                </SettingsGroup>
              )}
              <SettingsGroup
                id="settings-card-connection"
                title={t("settings.dialog.system.connectionGroup")}
                scope="workspace"
                highlighted={highlightedAnchor === "settings-card-connection"}
              >
                <ConnectionSettings
                  embedded
                  client={client}
                  onClose={onClose}
                  closeButton={closeButton}
                  onModels={() => select("models")}
                  onBusy={setConnectionBusy}
                  onDetailsChange={setConnectionDetails}
                />
              </SettingsGroup>
              <SettingsGroup
                id="settings-card-labs"
                title={t("settings.dialog.system.labsGroup")}
                scope="device"
                highlighted={highlightedAnchor === "settings-card-labs"}
              >
                <SettingsRow
                  as="label"
                  label={t("settings.dialog.labs.showExperimental")}
                  description={t("settings.dialog.labs.desc")}
                  control={
                    <Switch
                      aria-label={t("settings.dialog.labs.showExperimental")}
                      checked={prefs.experimentalApps}
                      onChange={(event) =>
                        onPreference({ experimentalApps: event.target.checked })
                      }
                    />
                  }
                />
                <div className="settings-row-embed">
                  <ul
                    className="settings-labs-grid"
                    aria-label={t("settings.dialog.labs.listAria")}
                  >
                    {EXPERIMENTAL_APPS_INFO.map((item) => (
                      <li key={item.id} className="settings-labs-card">
                        <div className="settings-labs-card-head">
                          <strong>{item.title}</strong>
                          <Badge variant="outline">{t("settings.dialog.labs.badge")}</Badge>
                        </div>
                        <p>{item.summary}</p>
                      </li>
                    ))}
                  </ul>
                </div>
              </SettingsGroup>
              <SettingsGroup
                id="settings-card-developer"
                title={t("settings.dialog.system.developerGroup")}
                scope="device"
                highlighted={highlightedAnchor === "settings-card-developer"}
              >
                <SettingsRow
                  as="label"
                  label={t("settings.connection.developerMode")}
                  description={t("settings.connection.developerModeDesc")}
                  control={
                    <Switch
                      aria-label={t("settings.connection.developerMode")}
                      checked={Boolean(prefs.developerMode)}
                      onChange={(event) =>
                        onPreference({ developerMode: event.target.checked })
                      }
                    />
                  }
                />
                {prefs.developerMode && client.online && dashboardUrl && (
                  <div className="settings-row-embed">
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      onClick={() => {
                        if (window.morphzDesktop?.openRuntimeDashboard) {
                          void window.morphzDesktop.openRuntimeDashboard();
                        } else if (window.morphzDesktop?.openExternal) {
                          void window.morphzDesktop.openExternal(dashboardUrl);
                        } else {
                          window.open(dashboardUrl, "_blank", "noopener,noreferrer");
                        }
                      }}
                    >
                      <ExternalLink size={14} aria-hidden="true" />
                      {t("settings.connection.openDashboard")}
                    </Button>
                  </div>
                )}
              </SettingsGroup>
            </section>
          )}
        </div>
      </div>
    </Dialog>
  );
}

function BrowserAccessSettings({ generation }: { generation: string }) {
  useLocale();
  const [enabled, setEnabled] = useState<boolean>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const access = window.morphzDesktop?.browser?.agentAccess;
  useEffect(() => {
    let active = true;
    access?.(generation).then(
      (value) => {
        if (active) setEnabled(value);
      },
      () => {
        if (active) setError(t("settings.dialog.browser.errorLoad"));
      },
    );
    return () => {
      active = false;
    };
  }, [generation, access]);
  async function change(value: boolean) {
    if (!access || saving) return;
    setSaving(true);
    setError("");
    try {
      setEnabled(await access(generation, value));
    } catch {
      setError(t("settings.dialog.browser.errorSave"));
    } finally {
      setSaving(false);
    }
  }
  return (
    <>
      <SettingsRow
        as="label"
        label={t("settings.dialog.browser.allowAgent")}
        description={t("settings.dialog.browser.desc")}
        control={
          <Switch
            aria-label={t("settings.dialog.browser.allowAgent")}
            checked={enabled === true}
            disabled={saving || enabled === undefined}
            onChange={(event) => void change(event.target.checked)}
          />
        }
      />
      {error && (
        <div className="settings-row-embed">
          <SettingsInlineBanner tone="error">{error}</SettingsInlineBanner>
        </div>
      )}
    </>
  );
}
