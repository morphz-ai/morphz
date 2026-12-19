import { useEffect, useRef, useState } from "react";
import { Pencil, Plus, RefreshCw, Trash2 } from "lucide-react";
import type {
  ChannelAccountView,
  ChannelKind,
} from "../../../../packages/core/src/channels.js";
import { Badge, Button, Input, Switch } from "../components/ui/index.js";
import { t, translate, useLocale } from "../i18n/index.js";
import {
  SettingsInlineBanner,
  SettingsPageHeader,
} from "../features/settings/SettingsPrimitives.js";
import {
  ChannelBrandIcon,
  channelStatusPresentation,
  getChannelUiMeta,
} from "./ChannelBrandIcon.js";
import {
  deleteChannelAccount,
  updateChannelAccount,
} from "./channel-client.js";
import { useChannelAccounts } from "./useChannels.js";

/**
 * Channel management panel inside `SettingsDialog` (`section = "channels"`).
 * Guarantees full channel onboarding, management, and direct conversation entry
 * even after the user unpins every application from the left sidebar.
 */
export function SettingsChannelsSection({
  active,
  revision,
  onBusy,
  onOpenConversation,
  onStartOnboarding,
}: {
  active: boolean;
  revision: number;
  onBusy?: (busy: boolean) => void;
  onOpenConversation?: (account: ChannelAccountView) => void;
  onStartOnboarding?: (options?: {
    channel?: ChannelKind;
    account?: ChannelAccountView;
  }) => void;
}) {
  useLocale();
  const {
    accounts,
    hasMore,
    loading,
    loadingMore,
    error,
    refresh,
    loadMore,
    upsertAccount,
    removeAccount,
  } = useChannelAccounts({
    enabled: active,
    revision,
    limit: 20,
  });

  const [mutatingId, setMutatingId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [actionError, setActionError] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftName, setDraftName] = useState("");
  const renameInputRef = useRef<HTMLInputElement>(null);
  const savingRenameRef = useRef(false);

  useEffect(() => {
    onBusy?.(mutatingId !== null);
  }, [mutatingId, onBusy]);

  useEffect(() => {
    if (!editingId) return;
    requestAnimationFrame(() => {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    });
  }, [editingId]);

  function beginRename(account: ChannelAccountView) {
    if (mutatingId || savingRenameRef.current) return;
    setActionError("");
    setEditingId(account.accountId);
    setDraftName(account.displayName);
  }

  async function commitRename(account: ChannelAccountView) {
    if (editingId !== account.accountId || savingRenameRef.current) return;
    const trimmed = draftName.trim().slice(0, 180);
    setEditingId(null);
    if (!trimmed || trimmed === account.displayName) {
      setDraftName("");
      return;
    }
    savingRenameRef.current = true;
    await patchAccount(account, { displayName: trimmed });
    savingRenameRef.current = false;
  }

  async function patchAccount(
    account: ChannelAccountView,
    patch: {
      displayName?: string;
      syncUiReplies?: boolean;
      paused?: boolean;
    },
  ) {
    if (mutatingId) return;
    setMutatingId(account.accountId);
    setActionError("");
    try {
      const updated = await updateChannelAccount({
        commandId: crypto.randomUUID(),
        accountId: account.accountId,
        expectedRevision: account.revision,
        ...patch,
      });
      upsertAccount(updated);
    } catch (err) {
      setActionError(
        err instanceof Error && err.message
          ? err.message
          : t("channels.error.updateSettings"),
      );
      void refresh();
    } finally {
      setMutatingId(null);
    }
  }

  async function handleDelete(account: ChannelAccountView) {
    if (mutatingId) return;
    setMutatingId(account.accountId);
    setActionError("");
    try {
      await deleteChannelAccount({
        commandId: crypto.randomUUID(),
        accountId: account.accountId,
        expectedRevision: account.revision,
      });
      removeAccount(account.accountId);
      setConfirmDeleteId(null);
    } catch (err) {
      setActionError(
        err instanceof Error && err.message
          ? err.message
          : t("channels.error.unbind"),
      );
      void refresh();
    } finally {
      setMutatingId(null);
    }
  }

  return (
    <section
      aria-label={t("channels.settings.panelLabel")}
      className="settings-channels-panel settings-stack"
    >
      <SettingsPageHeader
        title={t("channels.settings.title")}
        description={t("channels.settings.description")}
        scope="account"
        actions={
          onStartOnboarding && (
            <Button
              type="button"
              variant="primary"
              size="sm"
              onClick={() => onStartOnboarding()}
            >
              <Plus size={14} aria-hidden="true" />
              {t("channels.action.connectFull")}
            </Button>
          )
        }
      />

      {(error || actionError) && (
        <SettingsInlineBanner tone="error">
          {(actionError || error) ===
          translate("zh-CN", "channels.error.serviceNotEnabled")
            ? t("channels.error.serviceNotEnabled")
            : actionError || error}
        </SettingsInlineBanner>
      )}

      {loading && accounts.length === 0 ? (
        <p className="settings-note" role="status">
          {t("channels.settings.loading")}
        </p>
      ) : accounts.length === 0 ? (
        <div className="settings-channels-empty">
          <p>{t("channels.settings.empty")}</p>
          {onStartOnboarding && (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => onStartOnboarding()}
            >
              <Plus size={14} aria-hidden="true" />
              {t("channels.action.connectFirst")}
            </Button>
          )}
        </div>
      ) : (
        <div className="settings-channel-list">
          {accounts.map((account) => {
            const meta = getChannelUiMeta(account.channel);
            const status = channelStatusPresentation(account);
            const busy = mutatingId === account.accountId;
            const confirming = confirmDeleteId === account.accountId;
            const isEditing = editingId === account.accountId;
            const needsClaim = !account.ownerPeerId || account.ownerClaimPending;
            return (
              <article
                key={account.accountId}
                className="settings-channel-card"
                data-channel-settings-account={account.accountId}
              >
                <div className="settings-channel-card-top">
                  <div className="settings-channel-identity">
                    <ChannelBrandIcon channel={account.channel} size={18} />
                    <div>
                      <div className="settings-channel-title-row">
                        {isEditing ? (
                          <Input
                            unstyled
                            ref={renameInputRef}
                            type="text"
                            className="settings-channel-rename-input"
                            aria-label={t("channels.action.renameChannel")}
                            maxLength={180}
                            value={draftName}
                            onChange={(e) => setDraftName(e.target.value)}
                            onBlur={() => void commitRename(account)}
                            onKeyDown={(e) => {
                              if (
                                e.nativeEvent.isComposing ||
                                e.keyCode === 229
                              ) {
                                return;
                              }
                              if (e.key === "Enter") {
                                e.preventDefault();
                                void commitRename(account);
                              } else if (e.key === "Escape") {
                                e.preventDefault();
                                setEditingId(null);
                                setDraftName("");
                              }
                            }}
                          />
                        ) : (
                          <>
                            <strong
                              onDoubleClick={() => beginRename(account)}
                              title={t("channels.settings.doubleClickRename")}
                            >
                              {account.displayName}
                            </strong>
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-xs"
                              disabled={busy}
                              aria-label={t("channels.action.renameAccount", {
                                name: account.displayName,
                              })}
                              onClick={() => beginRename(account)}
                            >
                              <Pencil size={12} aria-hidden="true" />
                            </Button>
                          </>
                        )}
                        <Badge variant="outline">{meta.name}</Badge>
                        <Badge
                          variant={
                            status.tone === "online"
                              ? "success"
                              : status.tone === "warning" ||
                                  status.tone === "reconnecting"
                                ? "warning"
                                : status.tone === "error"
                                  ? "destructive"
                                  : "default"
                          }
                        >
                          {status.label}
                        </Badge>
                      </div>
                      <small className="settings-channel-sub">
                        {needsClaim
                          ? t("channels.settings.unverifiedSub")
                          : t("channels.settings.verifiedSub")}
                        {account.lastError ? ` · ${account.lastError}` : ""}
                      </small>
                    </div>
                  </div>
                  <div className="settings-channel-primary-actions">
                    {account.ownerClaimPending && onStartOnboarding && (
                      <Button
                        type="button"
                        variant="secondary"
                        size="xs"
                        disabled={busy}
                        onClick={() => onStartOnboarding({ account })}
                      >
                        {t("channels.action.completeVerification")}
                      </Button>
                    )}
                    {onOpenConversation && (
                      <Button
                        type="button"
                        variant="secondary"
                        size="xs"
                        disabled={busy}
                        onClick={() => onOpenConversation(account)}
                      >
                        {t("channels.action.openChat")}
                      </Button>
                    )}
                  </div>
                </div>

                <div className="settings-channel-controls">
                  <label className="settings-channel-toggle">
                    <span>
                      {t("channels.settings.syncDesktopReplies", {
                        name: meta.name,
                      })}
                    </span>
                    <Switch
                      checked={account.syncUiReplies}
                      disabled={busy}
                      onChange={(e) =>
                        void patchAccount(account, {
                          syncUiReplies: e.target.checked,
                        })
                      }
                    />
                  </label>
                </div>

                <div className="settings-channel-footer">
                  <div className="flex items-center gap-2">
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      disabled={busy}
                      onClick={() =>
                        void patchAccount(account, {
                          paused: account.status !== "paused",
                        })
                      }
                    >
                      {account.status === "paused"
                        ? t("channels.action.resumeConnection")
                        : t("channels.action.pauseConnection")}
                    </Button>
                    {onStartOnboarding && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        disabled={busy}
                        onClick={() => onStartOnboarding({ account })}
                      >
                        <RefreshCw size={12} aria-hidden="true" />
                        {t("channels.action.reloginOrUpdate")}
                      </Button>
                    )}
                  </div>
                  {confirming ? (
                    <div className="flex items-center gap-2">
                      <Button
                        type="button"
                        variant="destructive"
                        size="xs"
                        disabled={busy}
                        onClick={() => void handleDelete(account)}
                      >
                        {t("channels.action.confirmUnbind")}
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        disabled={busy}
                        onClick={() => setConfirmDeleteId(null)}
                      >
                        {t("channels.action.cancel")}
                      </Button>
                    </div>
                  ) : (
                    <Button
                      type="button"
                      variant="destructive-ghost"
                      size="xs"
                      disabled={busy}
                      onClick={() => setConfirmDeleteId(account.accountId)}
                    >
                      <Trash2 size={12} aria-hidden="true" />
                      {t("channels.action.unbind")}
                    </Button>
                  )}
                </div>
              </article>
            );
          })}
          {hasMore && (
            <div className="pt-2">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={loadingMore}
                onClick={() => void loadMore()}
              >
                {loadingMore
                  ? t("channels.action.loadingMore")
                  : t("channels.action.loadMore")}
              </Button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
