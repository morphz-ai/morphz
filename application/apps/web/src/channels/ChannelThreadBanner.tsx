import { useEffect, useId, useRef, useState } from "react";
import { useCopyReference } from "../resource-actions.js";
import {
  ChevronDown,
  Pause,
  Pencil,
  Play,
  RefreshCw,
  Repeat2,
  Settings2,
  Trash2,
} from "lucide-react";
import type { ChannelAccountView } from "../../../../packages/core/src/channels.js";
import { ComposerOptions } from "../ComposerOptions.js";
import {
  Badge,
  Button,
  Dialog,
  DialogBody,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  FieldError,
  Input,
  Switch,
} from "../components/ui/index.js";
import { t, useLocale } from "../i18n/index.js";
import {
  ChannelBrandIcon,
  channelStatusPresentation,
  getChannelUiMeta,
} from "./ChannelBrandIcon.js";
import {
  deleteChannelAccount,
  updateChannelAccount,
} from "./channel-client.js";
import { DialogueChannelSwitcher } from "./DialogueChannelSwitcher.js";

/**
 * Breadcrumb controls mounted inside `WorkspaceTopbar` when viewing a bound channel conversation.
 * Keeps header navigation single-layered across desktop and mobile viewports.
 */
export function ChannelThreadBanner({
  account,
  revision,
  onSelectMain,
  onSelectChannel,
  onAddChannel,
  onUpdated,
  onRemoved,
  onClaimOrRebind,
  onOpenSettings,
  onError,
}: {
  account: ChannelAccountView;
  revision: number;
  onSelectMain: () => void;
  onSelectChannel: (account: ChannelAccountView) => void;
  onAddChannel: () => void;
  onUpdated: (updated: ChannelAccountView) => void;
  onRemoved: (accountId: string) => void;
  onClaimOrRebind: (account: ChannelAccountView) => void;
  onOpenSettings: () => void;
  onError?: (message: string) => void;
}) {
  useLocale();
  const [busy, setBusy] = useState(false);
  const [confirmingRemove, setConfirmingRemove] = useState(false);
  const [deleteError, setDeleteError] = useState("");
  const copy = useCopyReference();
  const [renaming, setRenaming] = useState(false);
  const [draftName, setDraftName] = useState(account.displayName);
  const renameInputRef = useRef<HTMLInputElement>(null);
  const savingRenameRef = useRef(false);
  const confirmTitleId = useId();

  const meta = getChannelUiMeta(account.channel);
  const status = channelStatusPresentation(account);
  const needsClaim = !account.ownerPeerId || account.ownerClaimPending;
  const showStatusBadge = needsClaim || account.status !== "online";

  useEffect(() => {
    setRenaming(false);
    setDraftName(account.displayName);
  }, [account.accountId, account.displayName]);

  useEffect(() => {
    if (!renaming) return;
    requestAnimationFrame(() => {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    });
  }, [renaming]);

  function startRename() {
    if (busy) return;
    setDraftName(account.displayName);
    setRenaming(true);
  }

  async function commitRename() {
    if (!renaming || savingRenameRef.current) return;
    const trimmed = draftName.trim().slice(0, 180);
    setRenaming(false);
    if (!trimmed || trimmed === account.displayName) {
      setDraftName(account.displayName);
      return;
    }
    savingRenameRef.current = true;
    setBusy(true);
    try {
      const updated = await updateChannelAccount({
        commandId: crypto.randomUUID(),
        accountId: account.accountId,
        expectedRevision: account.revision,
        displayName: trimmed,
      });
      onUpdated(updated);
    } catch (err) {
      setDraftName(account.displayName);
      onError?.(
        err instanceof Error && err.message
          ? err.message
          : t("channels.error.renameChannel"),
      );
    } finally {
      savingRenameRef.current = false;
      setBusy(false);
    }
  }

  async function applyPatch(patch: {
    syncUiReplies?: boolean;
    paused?: boolean;
  }) {
    if (busy) return;
    setBusy(true);
    try {
      const updated = await updateChannelAccount({
        commandId: crypto.randomUUID(),
        accountId: account.accountId,
        expectedRevision: account.revision,
        ...patch,
      });
      onUpdated(updated);
    } catch (err) {
      onError?.(
        err instanceof Error && err.message
          ? err.message
          : t("channels.error.updateStatus"),
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleDelete() {
    if (busy) return;
    setBusy(true);
    setDeleteError("");
    try {
      await deleteChannelAccount({
        commandId: crypto.randomUUID(),
        accountId: account.accountId,
        expectedRevision: account.revision,
      });
      setConfirmingRemove(false);
      onRemoved(account.accountId);
    } catch (err) {
      setDeleteError(
        err instanceof Error && err.message
          ? err.message
          : t("channels.error.unbind"),
      );
    } finally {
      setBusy(false);
    }
  }

  const statusIndicator = showStatusBadge ? (
    <Badge
      className="shrink-0"
      title={account.lastError || status.label}
      variant={
        status.tone === "warning" || status.tone === "reconnecting"
          ? "warning"
          : status.tone === "error"
            ? "destructive"
            : "default"
      }
    >
      {status.label}
    </Badge>
  ) : (
    <span
      className="channel-status-dot"
      data-tone="online"
      title={status.label}
      aria-label={status.label}
    />
  );

  return (
    <>
      <div
        className="channel-topbar-controls"
        data-channel-banner={account.accountId}
      >
        {renaming ? (
          <>
            <span className="channel-topbar-icon" aria-hidden="true">
              <ChannelBrandIcon channel={account.channel} size={15} />
            </span>
            <Input
              unstyled
              ref={renameInputRef}
              type="text"
              className="channel-topbar-rename-input"
              aria-label={t("channels.action.renameChannel")}
              maxLength={180}
              value={draftName}
              onChange={(event) => setDraftName(event.target.value)}
              onBlur={() => void commitRename()}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.keyCode === 229) {
                  return;
                }
                if (event.key === "Enter") {
                  event.preventDefault();
                  void commitRename();
                } else if (event.key === "Escape") {
                  event.preventDefault();
                  setRenaming(false);
                  setDraftName(account.displayName);
                }
              }}
            />
            {statusIndicator}
          </>
        ) : (
          <DialogueChannelSwitcher
            revision={revision}
            selectedConversationId={account.conversationId}
            onSelectMain={onSelectMain}
            onSelectChannel={onSelectChannel}
            onAddChannel={onAddChannel}
            label={t("channels.switcher.triggerLabel")}
            triggerTitle={t("channels.switcher.triggerLabel")}
            triggerClassName="channel-topbar-switcher-trigger"
            triggerContent={
              <>
                <span className="channel-topbar-icon" aria-hidden="true">
                  <ChannelBrandIcon channel={account.channel} size={15} />
                </span>
                <strong className="channel-topbar-name">
                  {account.displayName}
                </strong>
                {statusIndicator}
                <ChevronDown
                  size={14}
                  className="channel-topbar-switcher-chevron"
                  aria-hidden="true"
                />
              </>
            }
          />
        )}
        {account.ownerClaimPending && (
          <Button
            type="button"
            variant="secondary"
            size="xs"
            className="channel-topbar-claim-btn"
            disabled={busy}
            onClick={() => onClaimOrRebind(account)}
          >
            {t("channels.action.completeVerification")}
          </Button>
        )}
        <ComposerOptions
          label={t("channels.banner.moreActionsLabel")}
          menuLabel={t("channels.banner.actionsMenuLabel")}
          align="start"
          below
          menuClassName="channel-options-menu"
          header={
            <div className="channel-menu-toggle-section">
              <label className="channel-menu-toggle">
                <span className="channel-menu-toggle-label">
                  <Repeat2 size={15} aria-hidden="true" />
                  <span>
                    {t("channels.banner.syncRepliesTo", { name: meta.name })}
                  </span>
                </span>
                <Switch
                  aria-label={t("channels.banner.syncRepliesTo", {
                    name: meta.name,
                  })}
                  checked={account.syncUiReplies}
                  disabled={busy}
                  onChange={(event) =>
                    void applyPatch({ syncUiReplies: event.target.checked })
                  }
                />
              </label>
            </div>
          }
          options={[
            copy({ kind: "conversation", projectId: account.projectId, id: account.conversationId }),
            {
              id: "rename",
              label: t("channels.action.rename"),
              icon: <Pencil />,
              disabled: busy,
              onSelect: startRename,
            },
            {
              id: "pause-resume",
              label:
                account.status === "paused"
                  ? t("channels.action.resumeConnection")
                  : account.status === "error" || account.status === "stopped"
                    ? t("channels.action.reconnect")
                    : t("channels.action.pauseConnection"),
              icon:
                account.status === "paused" ? (
                  <Play />
                ) : account.status === "error" || account.status === "stopped" ? (
                  <RefreshCw />
                ) : (
                  <Pause />
                ),
              disabled: busy,
              onSelect: () => {
                const shouldResume =
                  account.status === "paused" ||
                  account.status === "error" ||
                  account.status === "stopped";
                void applyPatch({ paused: !shouldResume });
              },
            },
            {
              id: "rebind",
              label: needsClaim
                ? t("channels.action.viewVerifyGuide")
                : t("channels.action.reloginOrUpdate"),
              icon: <RefreshCw />,
              disabled: busy,
              onSelect: () => onClaimOrRebind(account),
            },
            {
              id: "settings",
              label: t("channels.action.settings"),
              icon: <Settings2 />,
              disabled: busy,
              onSelect: onOpenSettings,
            },
            {
              id: "remove",
              label: t("channels.action.unbind"),
              icon: <Trash2 />,
              destructive: true,
              disabled: busy,
              onSelect: () => {
                setDeleteError("");
                setConfirmingRemove(true);
              },
            },
          ]}
        />
      </div>

      <Dialog
        open={confirmingRemove}
        onClose={() => !busy && setConfirmingRemove(false)}
        size="sm"
        busy={busy}
        aria-labelledby={confirmTitleId}
      >
        <DialogHeader>
          <DialogTitle id={confirmTitleId}>
            {t("channels.action.unbind")}
          </DialogTitle>
          <DialogClose
            aria-label={t("channels.action.cancelUnbind")}
            disabled={busy}
            onClick={() => setConfirmingRemove(false)}
          />
        </DialogHeader>
        <DialogBody>
          <DialogDescription>
            {t("channels.banner.unbindDescription", {
              name: account.displayName,
            })}
          </DialogDescription>
          {deleteError && <FieldError>{deleteError}</FieldError>}
        </DialogBody>
        <DialogFooter>
          <Button
            type="button"
            variant="ghost"
            disabled={busy}
            onClick={() => setConfirmingRemove(false)}
          >
            {t("channels.action.cancel")}
          </Button>
          <Button
            type="button"
            variant="destructive"
            disabled={busy}
            onClick={() => void handleDelete()}
          >
            {busy
              ? t("channels.action.unbinding")
              : t("channels.action.confirmUnbind")}
          </Button>
        </DialogFooter>
      </Dialog>
    </>
  );
}

/**
 * Pure helper computing the concise composer status hint text.
 * Returns `null` whenever connected and syncing normally.
 */
export function channelComposerHintText(
  account: ChannelAccountView,
): string | null {
  if (
    !account.ownerClaimPending &&
    account.ownerPeerId &&
    account.status === "online" &&
    account.autoReply &&
    account.syncUiReplies
  ) {
    return null;
  }

  const meta = getChannelUiMeta(account.channel);
  if (account.ownerClaimPending || !account.ownerPeerId) {
    return t("channels.hint.unverified");
  }
  if (account.status === "paused") {
    return t("channels.hint.paused");
  }
  if (account.status === "auth_expired") {
    return t("channels.hint.authExpired");
  }
  if (account.status === "connecting" || account.status === "reconnecting") {
    return t("channels.hint.connecting", { name: meta.name });
  }
  if (account.status !== "online") {
    return t("channels.hint.error", { name: meta.name });
  }
  return t("channels.hint.unsynced", { name: meta.name });
}

/**
 * Inline composer action-bar status helper shown ONLY on abnormal or unsynced states.
 * Returns `null` when healthy and syncing, and offers one-click recovery when actionable.
 */
export function ChannelComposerHint({
  account,
  onUpdated,
  onClaimOrRebind,
  onError,
}: {
  account: ChannelAccountView;
  onUpdated?: (updated: ChannelAccountView) => void;
  onClaimOrRebind?: (account: ChannelAccountView) => void;
  onError?: (message: string) => void;
}) {
  useLocale();
  const [busy, setBusy] = useState(false);
  const text = channelComposerHintText(account);
  if (!text) return null;

  const meta = getChannelUiMeta(account.channel);
  const needsClaim = account.ownerClaimPending || !account.ownerPeerId;
  const canResumeSync =
    !needsClaim &&
    account.status === "online" &&
    (!account.syncUiReplies || !account.autoReply);
  const canResumeConnection =
    !needsClaim &&
    (account.status === "paused" ||
      account.status === "error" ||
      account.status === "stopped");
  const canOpenVerifyOrRebind =
    (needsClaim || account.status === "auth_expired") &&
    Boolean(onClaimOrRebind);

  async function handleQuickRecover() {
    if (busy) return;
    if (canOpenVerifyOrRebind) {
      onClaimOrRebind?.(account);
      return;
    }
    setBusy(true);
    try {
      const updated = await updateChannelAccount({
        commandId: crypto.randomUUID(),
        accountId: account.accountId,
        expectedRevision: account.revision,
        ...(canResumeConnection
          ? { paused: false }
          : {
              syncUiReplies: true,
              ...(account.autoReply ? {} : { autoReply: true }),
            }),
      });
      onUpdated?.(updated);
    } catch (err) {
      onError?.(
        err instanceof Error && err.message
          ? err.message
          : t("channels.error.resumeSync"),
      );
    } finally {
      setBusy(false);
    }
  }

  if (canResumeSync || canResumeConnection || canOpenVerifyOrRebind) {
    const tooltip = canOpenVerifyOrRebind
      ? needsClaim
        ? t("channels.hint.tooltipVerify", { name: meta.name })
        : t("channels.hint.tooltipRelogin", { name: meta.name })
      : canResumeConnection
        ? account.status === "paused"
          ? t("channels.hint.tooltipResume", { name: meta.name })
          : account.lastError
            ? t("channels.hint.tooltipReconnectWithError", {
                error: account.lastError,
                name: meta.name,
              })
            : t("channels.hint.tooltipReconnect", { name: meta.name })
        : t("channels.hint.tooltipResync", { name: meta.name });
    return (
      <Button
        type="button"
        variant="ghost"
        size="xs"
        className="channel-composer-hint is-interactive"
        data-channel-composer-hint={account.channel}
        title={tooltip}
        disabled={busy}
        onClick={() => void handleQuickRecover()}
      >
        <ChannelBrandIcon channel={account.channel} size={12} />
        <span>{text}</span>
      </Button>
    );
  }

  return (
    <span
      className="channel-composer-hint"
      role="status"
      data-channel-composer-hint={account.channel}
      title={account.lastError || text}
    >
      <ChannelBrandIcon channel={account.channel} size={12} />
      <span>{text}</span>
    </span>
  );
}
