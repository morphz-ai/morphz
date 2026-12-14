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
  const canManageLocalExecutionNodes = Boolean(
    !client.boot?.capabilities.cloudWorkspaceProjection &&
      typeof window !== "undefined" &&
      window.morphzDesktop?.localEdge &&
      client.boot?.capabilities.runtime,
  );
  const sections = [
    ...(profile
      ? [{ id: "profile" as const, label: "个人资料", icon: UserRound }]
      : []),
    ...(client.boot!.capabilities.modelSettings
      ? [{ id: "models" as const, label: "模型与账号", icon: Settings2 }]
      : []),
    { id: "appearance" as const, label: "外观", icon: Palette },
    { id: "input" as const, label: "输入", icon: Keyboard },
    { id: "notifications" as const, label: "通知", icon: Bell },
    { id: "channels" as const, label: "消息通道", icon: MessageSquare },
    ...(typeof window !== "undefined" && window.morphzDesktop?.browser?.agentAccess
      ? [{ id: "browser" as const, label: "浏览器", icon: Compass }]
      : []),
    ...(client.boot!.capabilities.webSearchSettings
      ? [{ id: "web-search" as const, label: "网页搜索", icon: Globe }]
      : []),
    { id: "connection" as const, label: "智能体连接", icon: Plug },
    ...(canManageLocalExecutionNodes
      ? [{ id: "execution-nodes" as const, label: "执行节点", icon: Laptop }]
      : []),
    ...(typeof window !== "undefined" &&
    (window.morphzDesktop?.cloud ||
      client.boot?.capabilities.cloudWorkspaceProjection)
      ? [
          {
            id: "cloud" as const,
            label: window.morphzDesktop?.cloud ? "云端账号" : "云端工作空间",
            icon: Cloud,
          },
        ]
      : []),
    { id: "labs" as const, label: "实验室", icon: FlaskConical },
    { id: "storage" as const, label: "存储与清理", icon: HardDrive },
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
        <DialogTitle id={titleId}>设置</DialogTitle>
        <DialogClose
          ref={closeButton}
          aria-label="关闭设置"
          disabled={busy}
          onClick={onClose}
        />
      </DialogHeader>
      <div className="settings-layout">
        <nav
          className="settings-navigation"
          aria-label="设置分类"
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
              aria-current={active === id ? "page" : undefined}
              disabled={busy}
              onClick={() => select(id)}
            >
              <Icon size={16} />
              {label}
            </Button>
          ))}
        </nav>
        <div className="settings-content" ref={content}>
          {profile && visited.includes("profile") && (
            <section
              hidden={active !== "profile"}
              aria-label="个人资料设置面板"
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
            <section hidden={active !== "models"} aria-label="模型与账号">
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
              aria-label="外观设置面板"
            >
              <header>
                <h2>外观</h2>
              </header>
              <AppearanceChoices
                prefs={prefs}
                onPreference={onPreference}
                showBackdropHint
              />
              <Separator className="my-3" />
              <label className="settings-row">
                <span>
                  阅读字号<small>消息与文档正文，不改变 PDF 或网页。</small>
                </span>
                <Select
                  aria-label="阅读字号"
                  value={prefs.textSize}
                  onChange={(event) =>
                    onPreference({
                      textSize: event.target
                        .value as InterfacePreferences["textSize"],
                    })
                  }
                >
                  <option value="standard">标准</option>
                  <option value="large">较大</option>
                  <option value="larger">更大</option>
                </Select>
              </label>
              <p className="reading-size-preview" data-size={prefs.textSize}>
                让内容更容易阅读。Aa 123
              </p>
              <label className="settings-row">
                <span>
                  动画效果<small>减少界面动效和回复文字的渐入。</small>
                </span>
                <Select
                  aria-label="动画效果"
                  value={prefs.motion}
                  onChange={(event) =>
                    onPreference({
                      motion: event.target
                        .value as InterfacePreferences["motion"],
                    })
                  }
                >
                  <option value="system">跟随系统</option>
                  <option value="reduce">减少动画</option>
                </Select>
              </label>
              {(onPreviewWelcome || onStartTour) && (
                <>
                  <Separator className="my-3" />
                  <div className="settings-row">
                    <span>
                      新手引导
                      <small>重新查看首次欢迎页，或再次体验功能引导。</small>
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
                          欢迎页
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
                          功能引导
                        </Button>
                      )}
                    </div>
                  </div>
                </>
              )}
            </section>
          )}
          {visited.includes("input") && (
            <section hidden={active !== "input"} aria-label="输入设置面板">
              <header>
                <h2>输入</h2>
              </header>
              <label className="settings-row">
                <span>
                  发送快捷键
                  <small>
                    {prefs.sendShortcut === "enter"
                      ? "Shift + Enter 换行。"
                      : "Enter 换行，避免长文本误发送。"}
                  </small>
                </span>
                <Select
                  aria-label="发送快捷键"
                  className="w-full sm:w-44"
                  value={prefs.sendShortcut}
                  onChange={(event) =>
                    onPreference({
                      sendShortcut: event.target
                        .value as InterfacePreferences["sendShortcut"],
                    })
                  }
                >
                  <option value="enter">Enter 发送</option>
                  <option value="mod-enter">{modifier} + Enter 发送</option>
                </Select>
              </label>
              <h3 className="settings-subheading">发送方式</h3>
              <p className="settings-description">
                也可以按住 {option} 点击发送。更改快捷键时，两项会自动对调。
              </p>
              {([
                ["interrupt", "打断", "打断本机上一条回复，接着聊。"],
                ["parallel", "并发", "立即开始，当前任务继续进行。"],
                ["follow_up", "跟进", "等上一轮回复结束后再处理。"],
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
                    aria-label={`${name}快捷键`}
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
                  <h3 className="settings-subheading">跨端同步输入偏好</h3>
                  <p className="settings-description">
                    选择要在同一账号下同步的输入设置。
                  </p>
                  {([
                    ["inference", "模型与思考档位"],
                    ["target", "执行节点"],
                    ["approval", "默认审批方式"],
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
              <h3 className="settings-subheading">常用快捷键</h3>
              <dl className="settings-shortcuts">
                <div>
                  <dt>搜索资料</dt>
                  <dd>
                    <kbd>{modifier} K</kbd>
                  </dd>
                </div>
                <div>
                  <dt>显示／隐藏输入框</dt>
                  <dd>
                    <kbd>{modifier} J</kbd>
                  </dd>
                </div>
                <div>
                  <dt>对话内查找</dt>
                  <dd>
                    <kbd>{modifier} F</kbd>
                  </dd>
                </div>
                <div>
                  <dt>显示／隐藏侧边栏</dt>
                  <dd>
                    <kbd>{modifier} B</kbd>
                  </dd>
                </div>
                <div>
                  <dt>打开设置</dt>
                  <dd>
                    <kbd>{modifier} ,</kbd>
                  </dd>
                </div>
                <div>
                  <dt>关闭弹窗或菜单</dt>
                  <dd>
                    <kbd>Esc</kbd>
                  </dd>
                </div>
              </dl>
              <p className="settings-note">
                对话页使用 {modifier} J 聚焦输入框。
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
            <section className="settings-labs-section" aria-label="实验室功能">
              <header>
                <h2>实验室</h2>
              </header>
              <label className="settings-row">
                <span>显示实验性应用</span>
                <Switch
                  aria-label="显示实验性应用"
                  checked={prefs.experimentalApps}
                  onChange={(event) =>
                    onPreference({ experimentalApps: event.target.checked })
                  }
                />
              </label>
              <p className="settings-description">
                以下内置应用仍在密集打磨交互与功能，默认对外隐藏；开启后会在启动台和快捷入口中带「实验版」标记展示，既有资料仍可直接在资料库中打开查看。
              </p>
              <ul className="settings-labs-list" aria-label="实验性应用清单">
                {EXPERIMENTAL_APPS_INFO.map((item) => (
                  <li key={item.id} className="settings-labs-item">
                    <div className="settings-labs-item-head">
                      <strong>{item.title}</strong>
                      <span className="app-experimental-badge">实验版</span>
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
  const [enabled, setEnabled] = useState<boolean>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const access = window.morphzDesktop?.browser?.agentAccess;
  useEffect(() => {
    let active = true;
    access?.(generation).then(
      (value) => { if (active) setEnabled(value); },
      () => { if (active) setError("无法读取浏览器设置，请重新打开设置。"); },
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
      setError("未能更改浏览器设置，请重试。");
    } finally {
      setSaving(false);
    }
  }
  return (
    <>
      <header>
        <h2>内置浏览器</h2>
      </header>
      <label className="settings-row">
        <span>允许 Agent 使用内置浏览器</span>
        <Switch
          checked={enabled === true}
          disabled={saving || enabled === undefined}
          onChange={(event) => void change(event.target.checked)}
        />
      </label>
      <p className="settings-description">
        Agent 可以按你选择的审批方式操作当前网页和后台任务页。关闭后，你仍可自行浏览。
      </p>
      {error && <small role="status">{error}</small>}
    </>
  );
}
