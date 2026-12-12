import { useEffect, useRef, useState } from "react";
import { Plus } from "lucide-react";
import type { ChannelAccountView } from "../../../../packages/core/src/channels.js";
import { Button, Input } from "../components/ui/index.js";
import { cn } from "../lib/utils.js";
import {
  ChannelBrandIcon,
  channelStatusPresentation,
} from "./ChannelBrandIcon.js";
import { updateChannelAccount } from "./channel-client.js";
import { useChannelAccounts } from "./useChannels.js";

/**
 * Bounded, demand-driven channel account tree under `DIALOGUE_SIDEBAR_KEY`.
 * Mounted ONLY when the Dialogue sidebar row is expanded and sidebar is visible.
 */
export function DialogueChannelList({
  revision,
  selectedConversationId,
  onSelectChannel,
  onAddChannel,
  onAccountsChanged,
  onAccountUpdated,
}: {
  revision: number;
  selectedConversationId: string | null;
  onSelectChannel: (account: ChannelAccountView) => void;
  onAddChannel: () => void;
  onAccountsChanged?: (accounts: ChannelAccountView[]) => void;
  onAccountUpdated?: (account: ChannelAccountView) => void;
}) {
  const {
    accounts,
    hasMore,
    loading,
    loadingMore,
    error,
    loadMore,
    upsertAccount,
  } = useChannelAccounts({
    enabled: true,
    revision,
    limit: 20,
  });

  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftName, setDraftName] = useState("");
  const [renameError, setRenameError] = useState("");
  const renameInputRef = useRef<HTMLInputElement>(null);
  const savingRenameRef = useRef(false);

  useEffect(() => {
    onAccountsChanged?.(accounts);
  }, [accounts, onAccountsChanged]);

  useEffect(() => {
    if (!editingId) return;
    requestAnimationFrame(() => {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    });
  }, [editingId]);

  function beginRename(account: ChannelAccountView) {
    if (savingRenameRef.current) return;
    setRenameError("");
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
    setRenameError("");
    try {
      const updated = await updateChannelAccount({
        commandId: crypto.randomUUID(),
        accountId: account.accountId,
        expectedRevision: account.revision,
        displayName: trimmed,
      });
      upsertAccount(updated);
      onAccountUpdated?.(updated);
    } catch (err) {
      setRenameError(
        err instanceof Error && err.message ? err.message : "重命名失败。",
      );
    } finally {
      savingRenameRef.current = false;
    }
  }

  if (loading && accounts.length === 0) {
    return (
      <div className="sidebar-channel-list" role="region" aria-label="消息通道列表">
        <p className="sidebar-channel-empty">正在读取消息通道…</p>
      </div>
    );
  }

  if (error && accounts.length === 0) {
    return (
      <div className="sidebar-channel-list" role="region" aria-label="消息通道列表">
        <p className="sidebar-channel-empty" role="alert">
          {error}
        </p>
      </div>
    );
  }

  if (accounts.length === 0) {
    return (
      <div className="sidebar-channel-list" role="region" aria-label="消息通道列表">
        <p className="sidebar-channel-empty">暂未接入外部通道</p>
        <Button
          variant="ghost"
          size="xs"
          className="sidebar-channel-add-inline w-full justify-start"
          onClick={onAddChannel}
        >
          <Plus size={14} aria-hidden="true" />
          接入通道
        </Button>
      </div>
    );
  }

  return (
    <div className="sidebar-channel-list" role="region" aria-label="消息通道列表">
      {accounts.map((account) => {
        const status = channelStatusPresentation(account);
        const active = selectedConversationId === account.conversationId;
        const isEditing = editingId === account.accountId;
        const tooltipLabel =
          status.tone === "online"
            ? account.displayName
            : `${account.displayName} · ${status.label}`;

        if (isEditing) {
          return (
            <div
              key={account.accountId}
              className={cn(
                "sidebar-channel-item sidebar-channel-item-editing flex min-h-8 w-full items-center gap-2 rounded-[8px] px-2 py-1 text-[13px] text-ink",
                active &&
                  "bg-[var(--nav-selected)] [box-shadow:var(--nav-selected-outline)]",
              )}
              data-channel-account-id={account.accountId}
              data-channel-kind={account.channel}
            >
              <span className="sidebar-channel-icon" aria-hidden="true">
                <ChannelBrandIcon channel={account.channel} size={15} />
              </span>
              <Input
                unstyled
                ref={renameInputRef}
                type="text"
                className="sidebar-channel-rename-input"
                aria-label="重命名通道"
                maxLength={180}
                value={draftName}
                onChange={(event) => setDraftName(event.target.value)}
                onBlur={() => void commitRename(account)}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing || event.keyCode === 229) {
                    return;
                  }
                  if (event.key === "Enter") {
                    event.preventDefault();
                    void commitRename(account);
                  } else if (event.key === "Escape") {
                    event.preventDefault();
                    setEditingId(null);
                    setDraftName("");
                  }
                }}
              />
            </div>
          );
        }

        return (
          <Button
            key={account.accountId}
            variant="ghost"
            size="sm"
            className={cn(
              "sidebar-channel-item h-auto min-h-8 w-full justify-start gap-2 rounded-[8px] px-2 py-1 text-left text-[13px] font-normal text-ink-secondary hover:bg-hover hover:text-ink",
              active &&
                "bg-[var(--nav-selected)] font-medium text-ink [box-shadow:var(--nav-selected-outline)] hover:bg-[var(--nav-selected)]",
            )}
            data-channel-account-id={account.accountId}
            data-channel-kind={account.channel}
            aria-current={active ? "page" : undefined}
            title={tooltipLabel}
            onClick={() => onSelectChannel(account)}
            onDoubleClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              beginRename(account);
            }}
          >
            <span className="sidebar-channel-icon" aria-hidden="true">
              <ChannelBrandIcon channel={account.channel} size={15} />
            </span>
            <span className="sidebar-channel-name">{account.displayName}</span>
            <span
              className="sidebar-channel-status"
              data-tone={status.tone}
              title={status.label}
            >
              <span className="sidebar-channel-dot" aria-hidden="true" />
              <span className="sr-only">{status.label}</span>
            </span>
            {account.ownerClaimPending && (
              <span className="sidebar-channel-badge">待验证</span>
            )}
          </Button>
        );
      })}
      {renameError && (
        <p className="sidebar-channel-empty" role="alert">
          {renameError}
        </p>
      )}
      {hasMore && (
        <Button
          variant="ghost"
          size="xs"
          className="sidebar-channel-more w-full justify-start"
          disabled={loadingMore}
          onClick={() => void loadMore()}
        >
          {loadingMore ? "加载中…" : "加载更多通道"}
        </Button>
      )}
      <Button
        variant="ghost"
        size="xs"
        className="sidebar-channel-add-inline w-full justify-start"
        onClick={onAddChannel}
      >
        <Plus size={14} aria-hidden="true" />
        接入通道
      </Button>
    </div>
  );
}
