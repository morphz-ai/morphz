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
import {
  CHANNEL_UI_META,
  ChannelBrandIcon,
  channelStatusPresentation,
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
  const [busy, setBusy] = useState(false);
  const [confirmingRemove, setConfirmingRemove] = useState(false);
  const [deleteError, setDeleteError] = useState("");
  const copy = useCopyReference();
  const [renaming, setRenaming] = useState(false);
  const [draftName, setDraftName] = useState(account.displayName);
  const renameInputRef = useRef<HTMLInputElement>(null);
  const savingRenameRef = useRef(false);
  const confirmTitleId = useId();

  const meta = CHANNEL_UI_META[account.channel];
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
        err instanceof Error && err.message ? err.message : "重命名通道失败。",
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
        err instanceof Error && err.message ? err.message : "更新通道状态失败。",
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
        err instanceof Error && err.message ? err.message : "解除绑定失败。",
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
              aria-label="重命名通道"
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
            label="切换或接入通道"
            triggerTitle="切换或接入通道"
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
            完成验证
          </Button>
        )}
        <ComposerOptions
          label="通道更多操作"
          menuLabel="通道操作"
          align="start"
          below
          menuClassName="channel-options-menu"
          header={
            <div className="channel-menu-toggle-section">
              <label className="channel-menu-toggle">
                <span className="channel-menu-toggle-label">
                  <Repeat2 size={15} aria-hidden="true" />
                  <span>同步回复到{meta.name}</span>
                </span>
                <Switch
                  aria-label={`同步回复到${meta.name}`}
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
              label: "重命名",
              icon: <Pencil />,
              disabled: busy,
              onSelect: startRename,
            },
            {
              id: "pause-resume",
              label:
                account.status === "paused"
                  ? "恢复连接"
                  : account.status === "error" || account.status === "stopped"
                    ? "重新连接"
                    : "暂停连接",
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
              label: needsClaim ? "查看验证指引" : "重新登录 / 更新凭据",
              icon: <RefreshCw />,
              disabled: busy,
              onSelect: () => onClaimOrRebind(account),
            },
            {
              id: "settings",
              label: "通道设置",
              icon: <Settings2 />,
              disabled: busy,
              onSelect: onOpenSettings,
            },
            {
              id: "remove",
              label: "解除绑定",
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
          <DialogTitle id={confirmTitleId}>解除绑定</DialogTitle>
          <DialogClose
            aria-label="取消解除绑定"
            disabled={busy}
            onClick={() => setConfirmingRemove(false)}
          />
        </DialogHeader>
        <DialogBody>
          <DialogDescription>
            确定解除「{account.displayName}」的绑定吗？历史对话会保留在工作区，但不再收发新消息。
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
            取消
          </Button>
          <Button
            type="button"
            variant="destructive"
            disabled={busy}
            onClick={() => void handleDelete()}
          >
            {busy ? "解绑中…" : "确认解绑"}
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

  const meta = CHANNEL_UI_META[account.channel];
  if (account.ownerClaimPending || !account.ownerPeerId) {
    return "尚未完成本人验证";
  }
  if (account.status === "paused") {
    return "连接已暂停";
  }
  if (account.status === "auth_expired") {
    return "登录已过期";
  }
  if (account.status === "connecting" || account.status === "reconnecting") {
    return `正在连接${meta.name}…`;
  }
  if (account.status !== "online") {
    return `${meta.name}连接异常`;
  }
  return `未同步到${meta.name}`;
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
  const [busy, setBusy] = useState(false);
  const text = channelComposerHintText(account);
  if (!text) return null;

  const meta = CHANNEL_UI_META[account.channel];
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
        err instanceof Error && err.message ? err.message : "恢复同步失败。",
      );
    } finally {
      setBusy(false);
    }
  }

  if (canResumeSync || canResumeConnection || canOpenVerifyOrRebind) {
    const tooltip = canOpenVerifyOrRebind
      ? needsClaim
        ? `点击完成${meta.name}本人验证`
        : `点击重新登录${meta.name}`
      : canResumeConnection
        ? account.status === "paused"
          ? `点击恢复${meta.name}连接`
          : account.lastError
            ? `${account.lastError}（点击重新连接${meta.name}）`
            : `点击重新连接${meta.name}`
        : `点击重新开启同步回复到${meta.name}`;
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
