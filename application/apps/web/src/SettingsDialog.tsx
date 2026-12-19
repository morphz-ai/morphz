import type { ComposerPreferences } from "./useComposerPreferences.js";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import {
  Bell,
  Cloud,
  Compass,
  FlaskConical,
  Globe,
  HardDrive,
  Keyboard,
  Laptop,
  MessageSquare,
  Palette,
  Plug,
  Settings2,
  UserRound,
} from "lucide-react";
import { ProfileEditor } from "./ProfileEditor.js";
import type {
  ChannelAccountView,
  ChannelKind,
} from "../../../packages/core/src/channels.js";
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
import { LocalExecutionNodesSettings } from "./LocalExecutionNodesSettings.js";
import { StorageCleanupPanel } from "./features/settings/StorageCleanupPanel.js";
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
  Button,
  Dialog,
  DialogClose,
  DialogHeader,
  DialogTitle,
  Select,
  Separator,
  Switch,
} from "./components/ui/index.js";
import { t, useLocale } from "./i18n/index.js";

export type SettingsSection =
  | "profile"
  | "models"
  | "appearance"
  | "input"
  | "notifications"
  | "channels"
  | "browser"
  | "web-search"
  | "connection"
  | "execution-nodes"
  | "cloud"
  | "labs"
  | "storage";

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
  useLocale();
  const canManageLocalExecutionNodes = Boolean(
    !client.boot?.capabilities.cloudWorkspaceProjection &&
      typeof window !== "undefined" &&
      window.morphzDesktop?.localEdge &&
      client.boot?.capabilities.runtime,
  );
  const sections = [
    ...(profile
      ? [
          {
            id: "profile" as const,
            label: t("settings.dialog.nav.profile"),
            icon: UserRound,
          },
        ]
      : []),
    ...(client.boot!.capabilities.modelSettings
      ? [
          {
            id: "models" as const,
            label: t("settings.dialog.nav.models"),
            icon: Settings2,
          },
        ]
      : []),
    {
      id: "appearance" as const,
      label: t("settings.dialog.nav.appearance"),
      icon: Palette,
    },
    {
      id: "input" as const,
      label: t("settings.dialog.nav.input"),
      icon: Keyboard,
    },
    {
      id: "notifications" as const,
      label: t("settings.dialog.nav.notifications"),
      icon: Bell,
    },
    {
      id: "channels" as const,
      label: t("settings.dialog.nav.channels"),
      icon: MessageSquare,
    },
    ...(typeof window !== "undefined" && window.morphzDesktop?.browser?.agentAccess
      ? [
          {
            id: "browser" as const,
            label: t("settings.dialog.nav.browser"),
            icon: Compass,
          },
        ]
      : []),
    ...(client.boot!.capabilities.webSearchSettings
      ? [
          {
            id: "web-search" as const,
            label: t("settings.dialog.nav.webSearch"),
            icon: Globe,
          },
        ]
      : []),
    {
      id: "connection" as const,
      label: t("settings.dialog.nav.connection"),
      icon: Plug,
    },
    ...(canManageLocalExecutionNodes
      ? [
          {
            id: "execution-nodes" as const,
            label: t("settings.dialog.nav.executionNodes"),
            icon: Laptop,
          },
        ]
      : []),
    ...(typeof window !== "undefined" &&
    (window.morphzDesktop?.cloud ||
      client.boot?.capabilities.cloudWorkspaceProjection)
      ? [
          {
            id: "cloud" as const,
            label: window.morphzDesktop?.cloud
              ? t("settings.dialog.nav.cloudAccount")
              : t("settings.dialog.nav.cloudWorkspace"),
            icon: Cloud,
          },
        ]
      : []),
    {
      id: "labs" as const,
      label: t("settings.dialog.nav.labs"),
      icon: FlaskConical,
    },
    {
      id: "storage" as const,
      label: t("settings.dialog.nav.storage"),
      icon: HardDrive,
    },
  ];
  const first =
    sections.find((s) => s.id === initialSection)?.id ?? sections[0]!.id;
  const modifier = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘" : "Ctrl";
  const option = modifier === "⌘" ? "Option" : "Alt";
  const bindings = prefs.sendBindings ?? defaultSendBindings;
  const gestureLabels = {
    primary: prefs.sendShortcut === "enter" ? "Enter" : `${modifier} + Enter`,
    option: `${option} + Enter`,
    modifier: prefs.sendShortcut === "enter"
      ? `${modifier} + Enter`
      : `${modifier} + Shift + Enter`,
  };
  const [active, setActive] = useState<SettingsSection>(first);
  const [visited, setVisited] = useState<SettingsSection[]>([first]);
  const [modelBusy, setModelBusy] = useState(false);
  const [connectionBusy, setConnectionBusy] = useState(false);
  const [localNodesBusy, setLocalNodesBusy] = useState(false);
  const [notificationBusy, setNotificationBusy] = useState(false);
  const [channelsBusy, setChannelsBusy] = useState(false);
  const [cloudBusy, setCloudBusy] = useState(false);
  const [webSearchBusy, setWebSearchBusy] = useState(false);
  const [storageBusy, setStorageBusy] = useState(false);
  const [, setProfileBusy] = useState(false);
  const busy =
    modelBusy ||
    connectionBusy ||
    localNodesBusy ||
    notificationBusy ||
    channelsBusy ||
    cloudBusy ||
    webSearchBusy ||
    storageBusy;
  const content = useRef<HTMLDivElement>(null),
    closeButton = useRef<HTMLButtonElement>(null),
    titleId = useId();
  useLayoutEffect(() => {
    if (content.current) content.current.scrollTop = 0;
  }, [active]);
  function select(section: SettingsSection) {
    if (busy) return;
    setVisited((previous) =>
      previous.includes(section) ? previous : [...previous, section],
    );
    setActive(section);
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
            const index = buttons.indexOf(
              document.activeElement as HTMLButtonElement,
            );
            const next =
              event.key === "Home"
                ? 0
                : event.key === "End"
                  ? buttons.length - 1
                  : (index +
                      (["ArrowDown", "ArrowRight"].includes(event.key)
                        ? 1
                        : -1) +
                      buttons.length) %
                    buttons.length;
            buttons[next]?.focus();
          }}
        >
          {sections.map(({ id, label, icon: Icon }) => (
            <Button
              unstyled
              key={id}
              title={label}
              aria-current={active === id ? "page" : undefined}
              disabled={busy}
              onClick={() => select(id)}
            >
              <Icon size={16} aria-hidden="true" />
              <span>{label}</span>
            </Button>
          ))}
        </nav>
        <div className="settings-content" ref={content}>
          {profile && visited.includes("profile") && (
            <section
              hidden={active !== "profile"}
              aria-label={t("settings.dialog.panelAria.profile")}
            >
              <ProfileEditor
                key={profile.scope}
                subject="human"
                profile={profile}
                allowMotion={prefs.motion !== "reduce"}
                onBusy={setProfileBusy}
              />
            </section>
          )}
          {visited.includes("models") && (
            <section
              hidden={active !== "models"}
              aria-label={t("settings.dialog.nav.models")}
            >
              <ModelSettings
                embedded
                isCloudWorkspace={Boolean(
                  client.boot?.capabilities.cloudWorkspaceProjection,
                )}
                onChanged={() => void client.refresh()}
                onBusy={setModelBusy}
                exitLocked={busy}
                onClose={onClose}
                closeButton={closeButton}
              />
            </section>
          )}
          {visited.includes("appearance") && (
            <section
              hidden={active !== "appearance"}
              className="appearance-settings"
              aria-label={t("settings.dialog.panelAria.appearance")}
            >
              <header>
                <h2>{t("settings.dialog.nav.appearance")}</h2>
              </header>
              <AppearanceChoices
                prefs={prefs}
                onPreference={onPreference}
                showBackdropHint
              />
              <Separator className="my-3" />
              <label className="settings-row">
                <span>
                  {t("settings.dialog.appearance.textSize")}
                  <small>{t("settings.dialog.appearance.textSizeDesc")}</small>
                </span>
                <Select
                  aria-label={t("settings.dialog.appearance.textSize")}
                  value={prefs.textSize}
                  onChange={(event) =>
                    onPreference({
                      textSize: event.target
                        .value as InterfacePreferences["textSize"],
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
              </label>
              <p className="reading-size-preview" data-size={prefs.textSize}>
                {t("settings.dialog.appearance.textSizePreview")}
              </p>
              <label className="settings-row">
                <span>
                  {t("settings.dialog.appearance.motion")}
                  <small>{t("settings.dialog.appearance.motionDesc")}</small>
                </span>
                <Select
                  aria-label={t("settings.dialog.appearance.motion")}
                  value={prefs.motion}
                  onChange={(event) =>
                    onPreference({
                      motion: event.target
                        .value as InterfacePreferences["motion"],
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
              </label>
              {(onPreviewWelcome || onStartTour) && (
                <>
                  <Separator className="my-3" />
                  <div className="settings-row">
                    <span>
                      {t("settings.dialog.appearance.onboarding")}
                      <small>
                        {t("settings.dialog.appearance.onboardingDesc")}
                      </small>
                    </span>
                    <div className="flex items-center gap-2">
                      {onPreviewWelcome && (
                        <Button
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
                  </div>
                </>
              )}
            </section>
          )}
          {visited.includes("input") && (
            <section
              hidden={active !== "input"}
              aria-label={t("settings.dialog.panelAria.input")}
            >
              <header>
                <h2>{t("settings.dialog.nav.input")}</h2>
              </header>
              <label className="settings-row">
                <span>
                  {t("settings.dialog.input.sendShortcut")}
                  <small>
                    {prefs.sendShortcut === "enter"
                      ? t("settings.dialog.input.sendShortcutEnterDesc")
                      : t("settings.dialog.input.sendShortcutModDesc")}
                  </small>
                </span>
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
              </label>
              <h3 className="settings-subheading">
                {t("settings.dialog.input.sendModesHeading")}
              </h3>
              <p className="settings-description">
                {t("settings.dialog.input.sendModesDesc", { option })}
              </p>
              {([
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
              ] as const).map(([mode, name, detail]) => (
                <label className="settings-row" key={mode}>
                  <span>
                    <span className="inline-flex items-center gap-1.5 [&_svg]:size-4">
                      <SendModeIcon mode={mode} />
                      {name}
                    </span>
                    <small>{detail}</small>
                  </span>
                  <Select
                    aria-label={t("settings.dialog.input.modeShortcutAria", {
                      name,
                    })}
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
                      <option key={gesture} value={gesture}>{gestureLabels[gesture]}</option>
                    ))}
                  </Select>
                </label>
              ))}
              {composerPreferences && (
                <>
                  <h3 className="settings-subheading">
                    {t("settings.dialog.input.syncHeading")}
                  </h3>
                  <p className="settings-description">
                    {t("settings.dialog.input.syncDesc")}
                  </p>
                  {([
                    ["inference", t("settings.dialog.input.sync.inference")],
                    ["target", t("settings.dialog.input.sync.target")],
                    ["approval", t("settings.dialog.input.sync.approval")],
                  ] as const).map(([key, label]) => (
                    <label className="settings-row" key={key}>
                      <span>{label}</span>
                      <Switch
                        checked={composerPreferences.sync[key]}
                        disabled={composerPreferences.saving || !client.online ||
                          (key === "approval" && !client.boot?.capabilities.requestApprovalSettings)}
                        onChange={(event) => void composerPreferences.toggle(key, event.target.checked)}
                      />
                    </label>
                  ))}
                  {composerPreferences.error && (
                    <small role="status">{composerPreferences.error}</small>
                  )}
                </>
              )}
              <h3 className="settings-subheading">
                {t("settings.dialog.input.shortcutsHeading")}
              </h3>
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
            </section>
          )}
          {visited.includes("notifications") && (
            <div hidden={active !== "notifications"}>
              <NotificationPreferences
                client={client}
                onBusy={setNotificationBusy}
              />
            </div>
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
          {active === "browser" && client.boot && (
            <BrowserAccessSettings
              key={client.boot.csrfToken}
              generation={client.boot.csrfToken}
            />
          )}
          {active === "web-search" &&
            client.boot?.capabilities.webSearchSettings && (
              <WebSearchSettings
                key={`${client.boot.centerId}:${client.boot.principalId}:${client.boot.csrfToken}`}
                identityGeneration={client.boot.csrfToken}
                online={client.online}
                onBusy={setWebSearchBusy}
              />
            )}
          {visited.includes("connection") && (
            <div hidden={active !== "connection"}>
              <ConnectionSettings
                embedded
                client={client}
                onClose={onClose}
                closeButton={closeButton}
                onModels={() => select("models")}
                onBusy={setConnectionBusy}
                developerMode={prefs.developerMode}
                onDeveloperModeChange={(developerMode) =>
                  onPreference({ developerMode })
                }
              />
            </div>
          )}
          {canManageLocalExecutionNodes &&
            visited.includes("execution-nodes") && (
              <div hidden={active !== "execution-nodes"}>
                <LocalExecutionNodesSettings
                  active={active === "execution-nodes"}
                  onBusy={setLocalNodesBusy}
                  onAddExecutionNode={onAddExecutionNode}
                />
              </div>
            )}
          {typeof window !== "undefined" &&
            (window.morphzDesktop?.cloud ||
              client.boot?.capabilities.cloudWorkspaceProjection) &&
            visited.includes("cloud") && (
              <div hidden={active !== "cloud"}>
                <CloudWorkspaceSettings
                  client={client}
                  onBusy={setCloudBusy}
                  onAddExecutionNode={onAddExecutionNode}
                  onOpenLocalUpload={
                    onOpenLocalUpload
                      ? () => {
                          onClose();
                          onOpenLocalUpload();
                        }
                      : undefined
                  }
                />
              </div>
            )}
          {active === "labs" && (
            <section
              className="settings-labs-section"
              aria-label={t("settings.dialog.labs.aria")}
            >
              <header>
                <h2>{t("settings.dialog.nav.labs")}</h2>
              </header>
              <label className="settings-row">
                <span>{t("settings.dialog.labs.showExperimental")}</span>
                <Switch
                  aria-label={t("settings.dialog.labs.showExperimental")}
                  checked={prefs.experimentalApps}
                  onChange={(event) =>
                    onPreference({ experimentalApps: event.target.checked })
                  }
                />
              </label>
              <p className="settings-description">
                {t("settings.dialog.labs.desc")}
              </p>
              <ul
                className="settings-labs-list"
                aria-label={t("settings.dialog.labs.listAria")}
              >
                {EXPERIMENTAL_APPS_INFO.map((item) => (
                  <li key={item.id} className="settings-labs-item">
                    <div className="settings-labs-item-head">
                      <strong>{item.title}</strong>
                      <span className="app-experimental-badge">
                        {t("settings.dialog.labs.badge")}
                      </span>
                    </div>
                    <p>{item.summary}</p>
                  </li>
                ))}
              </ul>
            </section>
          )}
          {active === "storage" && (
            <StorageCleanupPanel
              client={client}
              onBusy={setStorageBusy}
              onPurgedIds={onPurgedIds}
            />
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
      (value) => { if (active) setEnabled(value); },
      () => { if (active) setError(t("settings.dialog.browser.errorLoad")); },
    );
    return () => { active = false; };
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
      <header>
        <h2>{t("settings.dialog.browser.heading")}</h2>
      </header>
      <label className="settings-row">
        <span>{t("settings.dialog.browser.allowAgent")}</span>
        <Switch
          checked={enabled === true}
          disabled={saving || enabled === undefined}
          onChange={(event) => void change(event.target.checked)}
        />
      </label>
      <p className="settings-description">
        {t("settings.dialog.browser.desc")}
      </p>
      {error && <small role="status">{error}</small>}
    </>
  );
}
