import {
  Cloud,
  Cpu,
  HardDrive,
  Keyboard,
  Laptop,
  MessageSquare,
  Palette,
  Settings,
  ShieldCheck,
  SlidersHorizontal,
  Smartphone,
  UserRound,
  Wrench,
  type LucideIcon,
} from "lucide-react";
import { t } from "../../i18n/index.js";

export type CanonicalSettingsSection =
  | "general"
  | "appearance"
  | "input"
  | "profile"
  | "authority"
  | "models"
  | "capabilities"
  | "channels"
  | "mobile"
  | "devices"
  | "cloud"
  | "storage"
  | "system";

export type SettingsSection =
  | CanonicalSettingsSection
  | "notifications"
  | "browser"
  | "web-search"
  | "connection"
  | "execution-nodes"
  | "labs";

export type SettingsGroupId =
  | "preferences"
  | "identity"
  | "connections"
  | "system";

export type SettingsNavItem = {
  id: CanonicalSettingsSection;
  group: SettingsGroupId;
  labelKey:
    | "settings.dialog.nav.general"
    | "settings.dialog.nav.appearance"
    | "settings.dialog.nav.input"
    | "settings.dialog.nav.profile"
    | "settings.dialog.nav.authority"
    | "settings.dialog.nav.models"
    | "settings.dialog.nav.capabilities"
    | "settings.dialog.nav.channels"
    | "settings.dialog.nav.mobile"
    | "settings.dialog.nav.devices"
    | "settings.dialog.nav.cloud"
    | "settings.dialog.nav.storage"
    | "settings.dialog.nav.system";
  icon: LucideIcon;
};

export const SETTINGS_GROUP_ORDER: readonly {
  id: SettingsGroupId;
  labelKey:
    | "settings.dialog.group.preferences"
    | "settings.dialog.group.identity"
    | "settings.dialog.group.connections"
    | "settings.dialog.group.system";
}[] = [
  { id: "preferences", labelKey: "settings.dialog.group.preferences" },
  { id: "identity", labelKey: "settings.dialog.group.identity" },
  { id: "connections", labelKey: "settings.dialog.group.connections" },
  { id: "system", labelKey: "settings.dialog.group.system" },
];

export const ALL_SETTINGS_NAV_ITEMS: readonly SettingsNavItem[] = [
  { id: "general", group: "preferences", labelKey: "settings.dialog.nav.general", icon: Settings },
  { id: "appearance", group: "preferences", labelKey: "settings.dialog.nav.appearance", icon: Palette },
  { id: "input", group: "preferences", labelKey: "settings.dialog.nav.input", icon: Keyboard },
  { id: "profile", group: "identity", labelKey: "settings.dialog.nav.profile", icon: UserRound },
  { id: "authority", group: "identity", labelKey: "settings.dialog.nav.authority", icon: ShieldCheck },
  { id: "models", group: "identity", labelKey: "settings.dialog.nav.models", icon: Cpu },
  { id: "capabilities", group: "identity", labelKey: "settings.dialog.nav.capabilities", icon: Wrench },
  { id: "channels", group: "connections", labelKey: "settings.dialog.nav.channels", icon: MessageSquare },
  { id: "mobile", group: "connections", labelKey: "settings.dialog.nav.mobile", icon: Smartphone },
  { id: "devices", group: "connections", labelKey: "settings.dialog.nav.devices", icon: Laptop },
  { id: "cloud", group: "connections", labelKey: "settings.dialog.nav.cloud", icon: Cloud },
  { id: "storage", group: "system", labelKey: "settings.dialog.nav.storage", icon: HardDrive },
  { id: "system", group: "system", labelKey: "settings.dialog.nav.system", icon: SlidersHorizontal },
];

export function resolveSettingsTarget(
  section?: SettingsSection,
): { section: CanonicalSettingsSection; anchor?: string } {
  switch (section) {
    case "notifications":
      return { section: "general", anchor: "settings-card-notifications" };
    case "browser":
      return { section: "capabilities", anchor: "settings-card-browser" };
    case "web-search":
      return { section: "capabilities", anchor: "settings-card-web-search" };
    case "execution-nodes":
      return { section: "devices" };
    case "connection":
      return { section: "system", anchor: "settings-card-connection" };
    case "labs":
      return { section: "system", anchor: "settings-card-labs" };
    case "general":
    case "appearance":
    case "input":
    case "profile":
    case "authority":
    case "models":
    case "capabilities":
    case "channels":
    case "mobile":
    case "devices":
    case "cloud":
    case "storage":
    case "system":
      return { section };
    default:
      return { section: "general" };
  }
}

export type SettingsSearchEntry = {
  id: string;
  section: CanonicalSettingsSection;
  anchor?: string;
  title: string;
  sectionLabel: string;
  description: string;
  keywords: string;
};

export function buildSettingsSearchEntries(options: {
  availableSections: ReadonlySet<CanonicalSettingsSection>;
  hasCloudEntryToggle: boolean;
  hasOnboarding: boolean;
  hasComposerSync: boolean;
  hasBrowser: boolean;
  hasWebSearch: boolean;
  hasDeveloperTools: boolean;
}): SettingsSearchEntry[] {
  const { availableSections } = options;
  const labelOf = (section: CanonicalSettingsSection) => {
    const item = ALL_SETTINGS_NAV_ITEMS.find((entry) => entry.id === section);
    return item ? t(item.labelKey) : section;
  };
  const entries: SettingsSearchEntry[] = [];
  const push = (
    id: string,
    section: CanonicalSettingsSection,
    title: string,
    description: string,
    keywords: string,
    anchor?: string,
  ) => {
    if (!availableSections.has(section)) return;
    entries.push({
      id,
      section,
      anchor,
      title,
      sectionLabel: labelOf(section),
      description,
      keywords,
    });
  };

  push(
    "general-lang",
    "general",
    t("settings.search.general.lang.title"),
    t("settings.search.general.lang.desc"),
    t("settings.search.general.lang.keywords"),
    "settings-card-language",
  );
  push(
    "general-notifications",
    "general",
    t("settings.search.general.notifications.title"),
    t("settings.search.general.notifications.desc"),
    t("settings.search.general.notifications.keywords"),
    "settings-card-notifications",
  );
  if (options.hasCloudEntryToggle) {
    push(
      "general-cloud-entry",
      "general",
      t("settings.search.general.cloudEntry.title"),
      t("settings.search.general.cloudEntry.desc"),
      t("settings.search.general.cloudEntry.keywords"),
      "settings-card-interface",
    );
  }
  if (options.hasOnboarding) {
    push(
      "general-onboarding",
      "general",
      t("settings.search.general.onboarding.title"),
      t("settings.search.general.onboarding.desc"),
      t("settings.search.general.onboarding.keywords"),
      "settings-card-interface",
    );
  }

  push(
    "appearance-theme",
    "appearance",
    t("settings.search.appearance.theme.title"),
    t("settings.search.appearance.theme.desc"),
    t("settings.search.appearance.theme.keywords"),
    "settings-card-theme",
  );
  push(
    "appearance-backdrop",
    "appearance",
    t("settings.search.appearance.backdrop.title"),
    t("settings.search.appearance.backdrop.desc"),
    t("settings.search.appearance.backdrop.keywords"),
    "settings-card-backdrop",
  );
  push(
    "appearance-reading",
    "appearance",
    t("settings.search.appearance.reading.title"),
    t("settings.search.appearance.reading.desc"),
    t("settings.search.appearance.reading.keywords"),
    "settings-card-reading",
  );

  push(
    "input-send",
    "input",
    t("settings.search.input.send.title"),
    t("settings.search.input.send.desc"),
    t("settings.search.input.send.keywords"),
    "settings-card-send",
  );
  if (options.hasComposerSync) {
    push(
      "input-sync",
      "input",
      t("settings.search.input.sync.title"),
      t("settings.search.input.sync.desc"),
      t("settings.search.input.sync.keywords"),
      "settings-card-sync",
    );
  }
  push(
    "input-shortcuts",
    "input",
    t("settings.search.input.shortcuts.title"),
    t("settings.search.input.shortcuts.desc"),
    t("settings.search.input.shortcuts.keywords"),
    "settings-card-shortcuts",
  );

  push(
    "profile-human",
    "profile",
    t("settings.search.profile.human.title"),
    t("settings.search.profile.human.desc"),
    t("settings.search.profile.human.keywords"),
    "settings-card-profile-human",
  );
  push(
    "profile-agent",
    "profile",
    t("settings.search.profile.agent.title"),
    t("settings.search.profile.agent.desc"),
    t("settings.search.profile.agent.keywords"),
    "settings-card-profile-agent",
  );

  push(
    "models-default",
    "models",
    t("settings.search.models.default.title"),
    t("settings.search.models.default.desc"),
    t("settings.search.models.default.keywords"),
    "settings-card-models-default",
  );
  push(
    "models-accounts",
    "models",
    t("settings.search.models.accounts.title"),
    t("settings.search.models.accounts.desc"),
    t("settings.search.models.accounts.keywords"),
    "settings-card-models-accounts",
  );

  if (options.hasBrowser) {
    push(
      "capabilities-browser",
      "capabilities",
      t("settings.search.capabilities.browser.title"),
      t("settings.search.capabilities.browser.desc"),
      t("settings.search.capabilities.browser.keywords"),
      "settings-card-browser",
    );
  }
  if (options.hasWebSearch) {
    push(
      "capabilities-search",
      "capabilities",
      t("settings.search.capabilities.search.title"),
      t("settings.search.capabilities.search.desc"),
      t("settings.search.capabilities.search.keywords"),
      "settings-card-web-search",
    );
  }

  push(
    "channels-main",
    "channels",
    t("settings.search.channels.title"),
    t("settings.search.channels.desc"),
    t("settings.search.channels.keywords"),
  );
  push(
    "mobile-main",
    "mobile",
    t("settings.search.mobile.title"),
    t("settings.search.mobile.desc"),
    t("settings.search.mobile.keywords"),
    "settings-card-mobile-pairing",
  );
  push(
    "devices-main",
    "devices",
    t("settings.search.devices.title"),
    t("settings.search.devices.desc"),
    t("settings.search.devices.keywords"),
  );
  push(
    "cloud-main",
    "cloud",
    t("settings.search.cloud.title"),
    t("settings.search.cloud.desc"),
    t("settings.search.cloud.keywords"),
  );
  push(
    "storage-main",
    "storage",
    t("settings.search.storage.title"),
    t("settings.search.storage.desc"),
    t("settings.search.storage.keywords"),
  );

  push(
    "system-connection",
    "system",
    t("settings.search.system.connection.title"),
    t("settings.search.system.connection.desc"),
    t("settings.search.system.connection.keywords"),
    "settings-card-connection",
  );
  push(
    "system-labs",
    "system",
    t("settings.search.system.labs.title"),
    t("settings.search.system.labs.desc"),
    t("settings.search.system.labs.keywords"),
    "settings-card-labs",
  );
  if (options.hasDeveloperTools) {
    push(
      "system-developer",
      "system",
      t("settings.search.system.developer.title"),
      t("settings.search.system.developer.desc"),
      t("settings.search.system.developer.keywords"),
      "settings-card-developer",
    );
  }

  return entries;
}

export function filterSettingsSearchEntries(
  entries: readonly SettingsSearchEntry[],
  query: string,
): SettingsSearchEntry[] {
  const normalized = query.trim().toLocaleLowerCase();
  if (!normalized) return [];
  const terms = normalized.split(/\s+/).filter(Boolean);
  return entries.filter((entry) => {
    const haystack =
      `${entry.title} ${entry.sectionLabel} ${entry.description} ${entry.keywords}`.toLocaleLowerCase();
    return terms.every((term) => haystack.includes(term));
  });
}
