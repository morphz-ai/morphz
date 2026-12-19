import {
  Bell,
  ChevronsUpDown,
  Cloud,
  Home,
  LogIn,
  LogOut,
  Palette,
  Search,
  Settings,
  UserRound,
} from "lucide-react";
import { ComposerOptions, type ComposerOption } from "./ComposerOptions.js";
import { HumanAvatar } from "./HumanAvatar.js";
import { t, useLocale } from "./i18n/index.js";

export function ProfileMenu({
  name,
  status,
  connected,
  compact = false,
  placement = compact ? "right" : "vertical",
  unreadNotifications = 0,
  onSearch,
  onAppearance,
  onNotifications,
  onSettings,
  onHome,
  onCloudWorkspace,
  cloudActionKind = "cloud",
  cloudLabel,
  cloudBadge,
  onLogout,
  onProfile,
  avatarSrc,
  avatarPosterSrc,
  avatarAnimated = false,
  allowMotion = true,
}: {
  name: string;
  status: string;
  connected: boolean;
  compact?: boolean;
  /** Desktop rail state is independent of the mobile icon-only trigger. */
  placement?: "vertical" | "right";
  unreadNotifications?: number;
  onSearch?: () => void;
  onAppearance?: () => void;
  onNotifications?: () => void;
  onSettings: () => void;
  onHome?: () => void;
  onCloudWorkspace?: () => void;
  cloudActionKind?: "login" | "cloud";
  cloudLabel?: string;
  cloudBadge?: string;
  onLogout?: () => void;
  onProfile?: () => void;
  avatarSrc?: string;
  avatarPosterSrc?: string;
  avatarAnimated?: boolean;
  allowMotion?: boolean;
}) {
  useLocale();
  const identity = (
    <>
      <span className="avatar" aria-hidden="true">
        {avatarSrc ? (
          <HumanAvatar
            name={name}
            src={avatarSrc}
            posterSrc={avatarPosterSrc}
            animated={avatarAnimated}
            allowMotion={allowMotion}
            size={32}
          />
        ) : (
          <UserRound />
        )}
        {unreadNotifications > 0 && <span className="profile-unread" />}
      </span>
      {!compact && (
        <span className="profile-identity">
          <span className="profile-name" title={name}>
            {name}
          </span>
          <span className="profile-status">
            <span
              className="presence-dot"
              data-online={connected}
              aria-hidden="true"
            />
            <span>{status}</span>
          </span>
        </span>
      )}
      {!compact && (
        <ChevronsUpDown className="sidebar-entry-chevron" aria-hidden="true" />
      )}
      {!connected && (
        <span className="profile-warning" aria-label={status}>
          !
        </span>
      )}
    </>
  );
  const options: ComposerOption[] = [
    ...(onProfile
      ? [
          {
            label: t("shell.profile.profile"),
            icon: <UserRound />,
            onSelect: onProfile,
          },
        ]
      : []),
    ...(onSearch
      ? [
          {
            label: t("shell.profile.searchLibrary"),
            text: t("shell.profile.searchShort"),
            icon: <Search />,
            shortcut: /Mac/.test(navigator.platform) ? "⌘K" : "Ctrl+K",
            keyShortcut: /Mac/.test(navigator.platform)
              ? "Meta+K"
              : "Control+K",
            onSelect: onSearch,
          },
        ]
      : []),
    ...(onAppearance
      ? [
          {
            label: t("shell.profile.appearance"),
            text: t("shell.profile.appearanceShort"),
            icon: <Palette />,
            onSelect: onAppearance,
          },
        ]
      : []),
    ...(onNotifications
      ? [
          {
            label: unreadNotifications
              ? t("shell.profile.notificationsUnread", {
                  count: unreadNotifications,
                })
              : t("shell.profile.notifications"),
            text: t("shell.profile.notifications"),
            icon: <Bell />,
            onSelect: onNotifications,
          },
        ]
      : []),
    ...(onCloudWorkspace
      ? [
          {
            label: cloudLabel ?? t("shell.profile.cloudAccount"),
            text: cloudBadge,
            icon: cloudActionKind === "login" ? <LogIn /> : <Cloud />,
            onSelect: onCloudWorkspace,
          },
        ]
      : []),
    {
      label: t("shell.profile.settings"),
      icon: <Settings />,
      onSelect: onSettings,
    },
    ...(onHome
      ? [
          {
            label: t("shell.profile.returnHome"),
            text: t("shell.profile.homeShort"),
            icon: <Home />,
            onSelect: onHome,
          },
        ]
      : []),
    ...(onLogout
      ? [
          {
            label: t("shell.profile.logout"),
            text: t("shell.profile.logoutShort"),
            icon: <LogOut />,
            destructive: true,
            onSelect: onLogout,
          },
        ]
      : []),
  ];
  return (
    <div
      className={`profile-controls${compact ? " profile-controls-compact" : ""}`}
    >
      <ComposerOptions
        label={t("shell.profile.menuLabel")}
        description={
          unreadNotifications
            ? t("shell.profile.menuDescriptionUnread", {
                name,
                status,
                count: unreadNotifications,
              })
            : t("shell.profile.menuDescription", { name, status })
        }
        menuLabel={t("shell.profile.menuLabel")}
        below={compact}
        placement={placement}
        matchTriggerWidth={placement === "vertical" && !compact}
        triggerClassName={
          compact ? "icon-button profile-compact" : "profile-trigger"
        }
        menuClassName="profile-menu"
        triggerIcon={identity}
        header={
          <div className="profile-menu-summary">
            <strong title={name}>{name}</strong>
            <span>
              <span className="presence-dot" data-online={connected} />
              {status}
            </span>
          </div>
        }
        options={options}
      />
    </div>
  );
}
