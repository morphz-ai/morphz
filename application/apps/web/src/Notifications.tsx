import { useEffect, useId, useRef, useState } from "react";
import { visibleProfileMenuTrigger } from "./profile-menu-focus.js";
import { Bell, Settings2 } from "lucide-react";
import { z } from "zod";
import { RequestError, scopedStorage, type WorkspaceClient } from "./client.js";
import { createRefreshDrain } from "./refresh-drain.js";
import {
  notificationsCacheState,
  syncWorkspaceCacheScope,
  workspaceCacheScope,
} from "./cache/workspace-caches.js";
import {
  Badge,
  Button,
  Dialog,
  DialogClose,
  DialogHeader,
  DialogTitle,
  FieldError,
  Radio,
} from "./components/ui/index.js";
import { t, useLocale } from "./i18n/index.js";
import {
  SettingsInlineBanner,
  SettingsRow,
  SettingsSegmented,
} from "./features/settings/SettingsPrimitives.js";

type NotificationReadScope = {
  isCurrent: () => boolean;
  isActive: () => boolean;
};

/** A change hint is invalidation, not notification data. Idle views never poll;
 * foreground/open/manual intent reconciles missed hints. Only an unknown read
 * receipt gets two bounded, same-command recovery attempts. */
function useNotificationRefresh(
  client: WorkspaceClient,
  read: (scope: NotificationReadScope) => Promise<boolean>,
) {
  const latest = useRef({
    read,
    online: client.online,
    connected: client.workspaceConnection === "connected",
  });
  latest.current = {
    read,
    online: client.online,
    connected: client.workspaceConnection === "connected",
  };
  const controller = useRef<(() => void) | null>(null);
  const request = () => controller.current?.();
  useEffect(() => {
    let alive = true,
      generation = 0,
      receiptRetries = 0,
      timer: ReturnType<typeof setTimeout> | undefined;
    const visible = () => document.visibilityState !== "hidden";
    const active = () => alive && latest.current.online;
    const drain = createRefreshDrain(async () => {
      if (!active() || !visible()) return false;
      const version = generation;
      const retryReceipt = await latest.current.read({
        isActive: active,
        isCurrent: () => active() && visible() && version === generation,
      });
      if (
        retryReceipt &&
        active() &&
        visible() &&
        version === generation &&
        receiptRetries < 2
      ) {
        if (timer !== undefined) clearTimeout(timer);
        timer = setTimeout(
          () => {
            timer = undefined;
            receiptRetries++;
            invalidate(false);
          },
          1000 * (receiptRetries + 1),
        );
      }
      return true;
    });
    function invalidate(explicit = true) {
      generation++;
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      if (explicit) receiptRetries = 0;
      if (active() && visible()) void drain.request().catch(() => {});
    }
    controller.current = invalidate;
    const changed = () => invalidate();
    const foreground = (event?: Event) => {
      if (!visible()) {
        generation++;
        if (timer !== undefined) clearTimeout(timer);
        timer = undefined;
        return;
      }
      if (event?.type === "focus" && latest.current.connected) return;
      invalidate();
    };
    window.addEventListener("morphz:notifications-changed", changed);
    window.addEventListener("focus", foreground);
    document.addEventListener("visibilitychange", foreground);
    // The revision effect below includes the initial authenticated read.
    return () => {
      alive = false;
      controller.current = null;
      if (timer !== undefined) clearTimeout(timer);
      window.removeEventListener("morphz:notifications-changed", changed);
      window.removeEventListener("focus", foreground);
      document.removeEventListener("visibilitychange", foreground);
    };
  }, []);
  const notificationRevision =
    client.domainChangeRevisions?.notifications ?? client.workspaceChangeRevision;
  useEffect(() => {
    if (!client.online) return;
    const fromStartup = notificationsCacheState.fromStartup;
    notificationsCacheState.fromStartup = false;
    if (fromStartup && notificationRevision === 0) {
      return;
    }
    request();
  }, [client.online, notificationRevision]);
  return request;
}

function readSharedNotifications(client: WorkspaceClient) {
  const scope =
    client.boot && client.contentAccessGeneration !== undefined
      ? workspaceCacheScope(client)
      : client.boot
        ? `${client.boot.centerId}:${client.boot.principalId}:${client.boot.csrfToken}`
        : null;
  syncWorkspaceCacheScope(scope);
  return notificationsCacheState.snapshot;
}

function writeSharedNotifications(
  client: WorkspaceClient,
  snapshot: z.infer<typeof schema>,
) {
  const scope =
    client.boot && client.contentAccessGeneration !== undefined
      ? workspaceCacheScope(client)
      : client.boot
        ? `${client.boot.centerId}:${client.boot.principalId}:${client.boot.csrfToken}`
        : null;
  syncWorkspaceCacheScope(scope);
  if (scope) {
    notificationsCacheState.snapshot = snapshot;
    notificationsCacheState.lastFetchedAt = Date.now();
  }
}

function notificationIdentity(client: WorkspaceClient) {
  const boot = client.boot;
  return boot
    ? `${boot.centerId}:${boot.principalId}:${boot.csrfToken}`
    : "disconnected";
}
const schema = z.object({
  mode: z.enum(["all", "off"]),
  revision: z.number().int().nonnegative(),
  unread: z.number(),
  items: z.array(
    z.object({
      id: z.string(),
      artifactId: z.string(),
      title: z.string(),
      reason: z.string(),
      read: z.boolean(),
    }),
  ),
});
function getNotificationModes() {
  return [
    { value: "all", label: t("shell.notifications.modeAll") },
    { value: "off", label: t("shell.notifications.modeOff") },
  ] as const;
}
const pendingReadSchema = z.object({
  action: z.literal("read"),
  ids: z
    .array(z.string().regex(/^[a-f0-9]{64}$/))
    .min(1)
    .max(200),
  commandId: z.uuid(),
  expectedRevision: z.number().int().nonnegative(),
});

type NotificationPreferencesProps = {
  client: WorkspaceClient;
  onBusy: (busy: boolean) => void;
  embedded?: boolean;
};
export function NotificationPreferences(props: NotificationPreferencesProps) {
  return (
    <ScopedNotificationPreferences
      key={notificationIdentity(props.client)}
      {...props}
    />
  );
}

function ScopedNotificationPreferences({
  client,
  onBusy,
  embedded = false,
}: NotificationPreferencesProps) {
  useLocale();
  const [view, setView] = useState<z.infer<typeof schema> | null>(() =>
    readSharedNotifications(client),
  );
  const [error, setError] = useState("");
  const [loadError, setLoadError] = useState("");
  const [busy, setBusy] = useState(false);
  const alive = useRef(false),
    pending = useRef(false),
    pendingChoice = useRef<{
      mode: "all" | "off";
      commandId: string;
      expectedRevision: number;
    } | null>(null),
    current = useRef(client);
  current.current = client;
  async function load(scope: NotificationReadScope) {
    if (pending.current || !scope.isActive()) return false;
    try {
      const next = schema.parse(await current.current.notifications());
      if (scope.isCurrent()) {
        writeSharedNotifications(current.current, next);
        setView(next);
        setLoadError("");
      }
    } catch {
      if (scope.isCurrent()) {
        setLoadError(t("shell.notifications.settingsLoadFailed"));
      }
    }
    return false;
  }
  const refresh = useNotificationRefresh(client, load);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      onBusy(false);
    };
  }, [onBusy]);
  async function change(mode: "all" | "off") {
    if (pending.current || !view) return;
    const previousView = view;
    const optimisticView: z.infer<typeof schema> = {
      ...view,
      mode,
      unread: mode === "all" ? view.items.filter((item) => !item.read).length : 0,
    };
    pending.current = true;
    setBusy(true);
    onBusy(true);
    setError("");
    setView(optimisticView);
    writeSharedNotifications(current.current, optimisticView);
    const command =
      pendingChoice.current?.mode === mode
        ? pendingChoice.current
        : {
            mode,
            commandId: crypto.randomUUID(),
            expectedRevision: view.revision,
          };
    pendingChoice.current = command;
    let reconcile = false;
    try {
      const next = schema.parse(
        await current.current.notifications({ action: "settings", ...command }),
      );
      if (!alive.current) return;
      pendingChoice.current = null;
      writeSharedNotifications(current.current, next);
      setView(next);
      window.dispatchEvent(new Event("morphz:notifications-cache-updated"));
    } catch (reason) {
      if (!alive.current) return;
      reconcile = true;
      setView(previousView);
      writeSharedNotifications(current.current, previousView);
      if (reason instanceof RequestError && reason.status === 409) {
        pendingChoice.current = null;
        setError(t("shell.notifications.settingsChanged"));
      } else {
        setError(t("shell.notifications.settingsSaveUnconfirmed"));
      }
    } finally {
      pending.current = false;
      if (alive.current) {
        setBusy(false);
        onBusy(false);
      }
    }
    // Release the mutation fence first; a reconciler started inside catch
    // immediately returns while pending. The command result remains final.
    if (alive.current && reconcile) refresh();
  }
  if (embedded) {
    return (
      <div
        className="notification-settings-embedded"
        aria-label={t("shell.notifications.prefsAria")}
        aria-busy={busy}
      >
        {(error || loadError) && (
          <div className="settings-row-embed">
            <SettingsInlineBanner
              tone="error"
              action={
                <Button variant="secondary" size="xs" onClick={refresh}>
                  {t("shell.notifications.retry")}
                </Button>
              }
            >
              {error || loadError}
            </SettingsInlineBanner>
          </div>
        )}
        {!view ? (
          !(error || loadError) && (
            <div className="settings-row-empty" role="status">
              {t("shell.notifications.loadingSettings")}
            </div>
          )
        ) : (
          <SettingsRow
            label={t("shell.notifications.scopeLegend")}
            description={t("shell.notifications.scopeHint")}
            control={
              <SettingsSegmented
                ariaLabel={t("shell.notifications.scopeLegend")}
                value={view.mode}
                disabled={busy}
                options={getNotificationModes().map((mode) => ({
                  value: mode.value,
                  label: mode.label,
                }))}
                onChange={(nextMode) => {
                  if (!busy) void change(nextMode);
                }}
              />
            }
          />
        )}
      </div>
    );
  }
  return (
    <section
      className="notification-settings"
      aria-label={t("shell.notifications.prefsAria")}
    >
      <header>
        <h2>{t("shell.notifications.title")}</h2>
      </header>
      {(error || loadError) && <FieldError>{error || loadError}</FieldError>}
      {view && loadError && (
        <Button variant="secondary" size="sm" onClick={refresh}>
          {t("shell.notifications.retry")}
        </Button>
      )}
      {!view &&
        (error || loadError ? (
          <Button variant="secondary" size="sm" onClick={refresh}>
            {t("shell.notifications.retry")}
          </Button>
        ) : (
          <p role="status">{t("shell.notifications.loadingSettings")}</p>
        ))}
      {view && (
        <fieldset
          className="notification-preferences"
          aria-busy={busy}
          aria-describedby="notification-mode-hint"
        >
          <legend>{t("shell.notifications.scopeLegend")}</legend>
          <div className="notification-modes">
            {getNotificationModes().map((mode) => (
              <label key={mode.value}>
                <Radio
                  unstyled
                  name="notification-mode"
                  value={mode.value}
                  checked={view.mode === mode.value}
                  aria-disabled={busy}
                  onClick={(event) => {
                    if (busy) event.preventDefault();
                  }}
                  onChange={() => {
                    if (!busy) void change(mode.value);
                  }}
                />
                <span>{mode.label}</span>
              </label>
            ))}
          </div>
          <p className="muted" id="notification-mode-hint">
            {t("shell.notifications.scopeHint")}
          </p>
        </fieldset>
      )}
    </section>
  );
}

type NotificationsProps = {
  client: WorkspaceClient;
  onOpen: (id: string) => void;
  onSettings: () => void;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  hideTrigger?: boolean;
  onUnreadChange?: (unread: number) => void;
};
export function Notifications(props: NotificationsProps) {
  return (
    <ScopedNotifications key={notificationIdentity(props.client)} {...props} />
  );
}

function ScopedNotifications({
  client,
  onOpen,
  onSettings,
  open: controlledOpen,
  onOpenChange,
  hideTrigger = false,
  onUnreadChange,
}: NotificationsProps) {
  useLocale();
  const [view, setView] = useState<z.infer<typeof schema>>(
    () =>
      readSharedNotifications(client) ?? {
        mode: "all",
        revision: 0,
        unread: 0,
        items: [],
      },
  ),
    [loaded, setLoaded] = useState(() => Boolean(readSharedNotifications(client))),
    [localOpen, setLocalOpen] = useState(false),
    [error, setError] = useState(""),
    [loadError, setLoadError] = useState("");
  const open = controlledOpen ?? localOpen;
  function setOpen(next: boolean) {
    if (controlledOpen === undefined) setLocalOpen(next);
    onOpenChange?.(next);
  }
  useEffect(() => {
    onUnreadChange?.(view.unread);
  }, [view.unread, onUnreadChange]);
  const alive = useRef(true);
  const storage = useState(() =>
    scopedStorage(
      client.boot
        ? `${client.boot.centerId}:${client.boot.principalId}`
        : "disconnected",
    ),
  )[0];
  const pendingReads = useRef(
    new Set(
      z
        .array(z.string().regex(/^[a-f0-9]{64}$/))
        .max(200)
        .catch([])
        .parse(storage.readLocal("notification-reads", [])),
    ),
  );
  const pendingBatch = useRef(
    pendingReadSchema
      .nullable()
      .catch(null)
      .parse(storage.readLocal("notification-read-batch", null)),
  );
  function rememberReads() {
    try {
      storage.writeLocal(
        "notification-reads",
        [...pendingReads.current].slice(-200),
      );
      storage.writeLocal("notification-read-batch", pendingBatch.current);
    } catch {
      /* Reading a task never depends on local receipt persistence. */
    }
  }
  const trigger = useRef<HTMLButtonElement>(null),
    heading = useRef<HTMLHeadingElement>(null),
    titleId = useId(),
    current = useRef(client);
  current.current = client;
  async function load(scope: NotificationReadScope) {
    let retryReceipt = false;
    try {
      let next = schema.parse(await current.current.notifications());
      if (!scope.isCurrent()) return false;
      if (pendingReads.current.size) {
        if (!pendingBatch.current) {
          pendingBatch.current = {
            action: "read",
            ids: [...pendingReads.current].slice(0, 200),
            commandId: crypto.randomUUID(),
            expectedRevision: next.revision,
          };
          rememberReads();
        }
        try {
          const batch = pendingBatch.current;
          next = schema.parse(await current.current.notifications(batch));
          if (!scope.isActive()) return false;
          for (const id of batch.ids) pendingReads.current.delete(id);
          pendingBatch.current = null;
          rememberReads();
        } catch (reason) {
          if (!scope.isActive()) return false;
          if (
            reason instanceof RequestError &&
            [403, 409].includes(reason.status)
          ) {
            if (reason.status === 403) {
              const visible = new Set(next.items.map((item) => item.id));
              for (const id of pendingReads.current)
                if (!visible.has(id)) pendingReads.current.delete(id);
            }
            pendingBatch.current = null;
            rememberReads();
            retryReceipt = reason.status === 409;
          } else {
            // Unknown acknowledgements retry only twice, retaining this
            // immutable command. Afterwards foreground/open/manual intent
            // can reconcile it; healthy idle never repeats writes or reads.
            retryReceipt = true;
          }
        }
      }
      if (scope.isCurrent()) {
        const pending = pendingReads.current;
        const items = next.items.map((item) => ({
          ...item,
          read: item.read || pending.has(item.id),
        }));
        const viewValue = {
          ...next,
          items,
          unread:
            next.mode === "all" ? items.filter((item) => !item.read).length : 0,
        };
        writeSharedNotifications(current.current, viewValue);
        setView(viewValue);
        setLoaded(true);
        setLoadError(
          retryReceipt ? t("shell.notifications.readUnconfirmed") : "",
        );
      }
    } catch {
      if (scope.isCurrent()) {
        setLoaded(true);
        setLoadError(t("shell.notifications.syncFailed"));
      }
    }
    return retryReceipt;
  }
  const refresh = useNotificationRefresh(client, load);
  useEffect(() => {
    alive.current = true;
    const syncCache = () => {
      const cached = readSharedNotifications(current.current);
      if (cached && alive.current) setView(cached);
    };
    window.addEventListener("morphz:notifications-cache-updated", syncCache);
    return () => {
      alive.current = false;
      window.removeEventListener("morphz:notifications-cache-updated", syncCache);
    };
  }, []);
  useEffect(() => {
    if (open) refresh();
  }, [open]);
  function settings() {
    setOpen(false);
    trigger.current?.focus();
    onSettings();
  }
  function markAllRead() {
    const unreadItems = view.items.filter((item) => !item.read);
    if (!unreadItems.length) return;
    const hexIds = unreadItems
      .map((item) => item.id)
      .filter((itemId) => /^[a-f0-9]{64}$/.test(itemId))
      .slice(0, 200);
    if (!hexIds.length) {
      setView((previous) => ({
        ...previous,
        unread: 0,
        items: previous.items.map((item) => ({ ...item, read: true })),
      }));
      return;
    }
    for (const itemId of hexIds) pendingReads.current.add(itemId);
    const batch: z.infer<typeof pendingReadSchema> = {
      action: "read",
      ids: hexIds,
      commandId: crypto.randomUUID(),
      expectedRevision: view.revision,
    };
    pendingBatch.current = batch;
    rememberReads();
    const optimistic: z.infer<typeof schema> = {
      ...view,
      unread: 0,
      items: view.items.map((item) => ({ ...item, read: true })),
    };
    writeSharedNotifications(current.current, optimistic);
    setView(optimistic);
    void (async () => {
      try {
        const confirmed = schema.parse(await current.current.notifications(batch));
        if (!alive.current) return;
        for (const id of batch.ids) pendingReads.current.delete(id);
        pendingBatch.current = null;
        rememberReads();
        writeSharedNotifications(current.current, confirmed);
        setView(confirmed);
      } catch (reason) {
        if (!alive.current) return;
        if (reason instanceof RequestError && reason.status === 409) {
          pendingBatch.current = null;
          rememberReads();
          refresh();
        }
      }
    })();
  }
  return (
    <>
      {!hideTrigger && (
        <Button
          ref={trigger}
          variant="ghost"
          size="icon"
          className="icon-button notification-trigger relative"
          aria-label={
            view.unread
              ? t("shell.notifications.triggerUnread", { count: view.unread })
              : t("shell.notifications.title")
          }
          title={t("shell.notifications.title")}
          onClick={() => setOpen(true)}
        >
          <Bell size={16} aria-hidden="true" />
          {view.unread > 0 && (
            <Badge unstyled className="notification-badge" aria-hidden="true">
              {view.unread > 99 ? "99+" : view.unread}
            </Badge>
          )}
        </Button>
      )}
      {open && (
        <Dialog
          className="notification-dialog"
          aria-labelledby={titleId}
          lightDismiss
          initialFocus={heading}
          fallbackFocus={visibleProfileMenuTrigger}
          onClose={() => setOpen(false)}
          size="md"
        >
          <DialogHeader>
            <DialogTitle id={titleId} ref={heading} tabIndex={-1}>
              {t("shell.notifications.title")}
            </DialogTitle>
            <div className="flex items-center gap-1">
              {view.items.some((item) => !item.read) && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="px-2 text-xs"
                  onClick={markAllRead}
                >
                  {t("shell.notifications.markAllRead")}
                </Button>
              )}
              <Button
                variant="ghost"
                size="icon"
                aria-label={t("shell.notifications.settingsAria")}
                onClick={settings}
              >
                <Settings2 className="w-4 h-4" aria-hidden="true" />
              </Button>
              <DialogClose
                aria-label={t("shell.notifications.closeAria")}
                onClick={() => setOpen(false)}
              />
            </div>
          </DialogHeader>
          {(error || loadError) && <FieldError>{error || loadError}</FieldError>}
          {loadError && (
            <Button variant="secondary" size="sm" className="self-start" onClick={refresh}>
              {t("shell.notifications.retrySync")}
            </Button>
          )}
          <div className="notification-list">
            {view.items.map((i) => (
              <Button
                unstyled
                key={i.id}
                data-unread={!i.read}
                aria-label={
                  i.read
                    ? t("shell.notifications.itemReadAria", {
                        title: i.title,
                        reason: i.reason,
                      })
                    : t("shell.notifications.itemUnreadAria", {
                        title: i.title,
                        reason: i.reason,
                      })
                }
                onClick={async () => {
                  setError("");
                  try {
                    // Navigation must not wait on a read receipt. Refresh first
                    // only to revalidate the current authorized workspace.
                    await current.current.verifyArtifact(i.artifactId);
                    if (!alive.current || !current.current.online) return;
                    pendingReads.current.add(i.id);
                    rememberReads();
                    setOpen(false);
                    onOpen(i.artifactId);
                    window.dispatchEvent(
                      new Event("morphz:notifications-changed"),
                    );
                  } catch (e) {
                    if (!alive.current) return;
                    setError(
                      e instanceof RequestError &&
                        [401, 403, 404].includes(e.status)
                        ? t("shell.notifications.permissionDenied")
                        : t("shell.notifications.permissionVerifyFailed"),
                    );
                  }
                }}
              >
                <strong>{i.title}</strong>
                <small>{i.reason}</small>
              </Button>
            ))}
            {!view.items.length && !loaded && !error && !loadError && (
              <p className="notification-empty" role="status" aria-live="polite">
                {t("shell.notifications.loading")}
              </p>
            )}
            {!view.items.length && loaded && !error && !loadError && (
              <p className="notification-empty">{t("shell.notifications.empty")}</p>
            )}
          </div>
        </Dialog>
      )}
    </>
  );
}
