import { useEffect, useRef, useState } from "react";
import { Pencil, Plus, RefreshCw, Trash2 } from "lucide-react";
import type {
  ChannelAccountView,
  ChannelKind,
} from "../../../../packages/core/src/channels.js";
import { Badge, Button, Input, Switch } from "../components/ui/index.js";
import {
  CHANNEL_UI_META,
  ChannelBrandIcon,
  channelStatusPresentation,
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
        err instanceof Error && err.message ? err.message : "更新通道设置失败。",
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
        err instanceof Error && err.message ? err.message : "解除绑定失败。",
      );
      void refresh();
    } finally {
      setMutatingId(null);
    }
  }

  return (
    <section aria-label="消息通道设置面板" className="settings-channels-panel">
      <header className="settings-channels-header">
        <div>
          <h2>消息通道</h2>
          <p className="settings-description">
            管理已接入的微信、飞书、企业微信、钉钉、Telegram 与 Discord 账号，支持重命名、同步设置与随时打开对话。
          </p>
        </div>
        {onStartOnboarding && (
          <Button
            type="button"
            variant="primary"
            size="sm"
            onClick={() => onStartOnboarding()}
          >
            <Plus size={14} aria-hidden="true" />
            接入消息通道
          </Button>
        )}
      </header>

      {(error || actionError) && (
        <p className="form-error" role="alert">
          {actionError || error}
        </p>
      )}

      {loading && accounts.length === 0 ? (
        <p className="settings-note" role="status">
          正在加载已接入的消息通道…
        </p>
      ) : accounts.length === 0 ? (
        <div className="settings-channels-empty">
          <p>还没有接入任何外部消息通道。</p>
          {onStartOnboarding && (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => onStartOnboarding()}
            >
              <Plus size={14} aria-hidden="true" />
              接入第一个通道
            </Button>
          )}
        </div>
      ) : (
        <div className="settings-channel-list">
          {accounts.map((account) => {
            const meta = CHANNEL_UI_META[account.channel];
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
                            aria-label="重命名通道"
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
                              title="双击可重命名"
                            >
                              {account.displayName}
                            </strong>
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-xs"
                              disabled={busy}
                              aria-label={`重命名 ${account.displayName}`}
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
                          ? "待本人验证（完成前外部消息不会进入对话）"
                          : "已验证本人"}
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
                        完成验证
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
                        打开对话
                      </Button>
                    )}
                  </div>
                </div>

                <div className="settings-channel-controls">
                  <label className="settings-channel-toggle">
                    <span>电脑端回复同步到 {meta.name}</span>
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
                      {account.status === "paused" ? "恢复连接" : "暂停连接"}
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
                        重新登录 / 更新凭据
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
                        确认解绑
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        disabled={busy}
                        onClick={() => setConfirmDeleteId(null)}
                      >
                        取消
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
                      解除绑定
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
                {loadingMore ? "加载中…" : "加载更多通道"}
              </Button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
