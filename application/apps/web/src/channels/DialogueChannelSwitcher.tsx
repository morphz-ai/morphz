import type { ReactNode } from "react";
import { useCopyReference } from "../resource-actions.js";
import {
  Check,
  ChevronDown,
  MessageSquare,
  Plus,
} from "lucide-react";
import type { ChannelAccountView } from "../../../../packages/core/src/channels.js";
import { ComposerOptions } from "../ComposerOptions.js";
import { Button } from "../components/ui/index.js";
import { t, useLocale } from "../i18n/index.js";
import {
  ChannelBrandIcon,
  channelStatusPresentation,
} from "./ChannelBrandIcon.js";
import { useChannelAccounts } from "./useChannels.js";

function DialogueChannelSwitcherMenu({
  revision,
  selectedConversationId,
  onSelectMain,
  onSelectChannel,
  onAddChannel,
  onClose,
}: {
  revision: number;
  selectedConversationId: string | null;
  onSelectMain: () => void;
  onSelectChannel: (account: ChannelAccountView) => void;
  onAddChannel: () => void;
  onClose: () => void;
}) {
  useLocale();
  const { accounts, hasMore, loading, loadingMore, error, loadMore } =
    useChannelAccounts({
      enabled: true,
      revision,
      limit: 20,
    });

  return (
    <>
      <Button
        variant="ghost"
        size="sm"
        type="button"
        className="dialogue-channel-switcher-item justify-start"
        data-switcher-main="true"
        aria-current={!selectedConversationId ? "page" : undefined}
        onClick={() => {
          onClose();
          onSelectMain();
        }}
      >
        <MessageSquare size={15} aria-hidden="true" />
        <span className="dialogue-channel-switcher-name">
          {t("channels.switcher.mainChat")}
        </span>
        {!selectedConversationId && (
          <Check
            size={14}
            className="dialogue-channel-switcher-check"
            aria-hidden="true"
          />
        )}
      </Button>
      <div className="dialogue-channel-switcher-divider" role="separator" />
      <div
        className="dialogue-channel-switcher-list"
        role="region"
        aria-label={t("channels.switcher.connectedRegionLabel")}
      >
        {loading && accounts.length === 0 ? (
          <p className="dialogue-channel-switcher-empty">
            {t("channels.switcher.loading")}
          </p>
        ) : error && accounts.length === 0 ? (
          <p className="dialogue-channel-switcher-empty" role="alert">
            {error}
          </p>
        ) : accounts.length === 0 ? (
          <p className="dialogue-channel-switcher-empty">
            {t("channels.list.empty")}
          </p>
        ) : (
          accounts.map((account) => {
            const status = channelStatusPresentation(account);
            const active = selectedConversationId === account.conversationId;
            const tooltipLabel =
              status.tone === "online"
                ? account.displayName
                : `${account.displayName} · ${status.label}`;
            return (
              <Button
                variant="ghost"
                size="sm"
                key={account.accountId}
                type="button"
                className="dialogue-channel-switcher-item justify-start"
                data-switcher-channel-id={account.accountId}
                data-channel-kind={account.channel}
                aria-current={active ? "page" : undefined}
                title={tooltipLabel}
                onClick={() => {
                  onClose();
                  onSelectChannel(account);
                }}
              >
                <span className="sidebar-channel-icon" aria-hidden="true">
                  <ChannelBrandIcon channel={account.channel} size={15} />
                </span>
                <span className="dialogue-channel-switcher-name">
                  {account.displayName}
                </span>
                <span
                  className="sidebar-channel-status"
                  data-tone={status.tone}
                  title={status.label}
                >
                  <span className="sidebar-channel-dot" aria-hidden="true" />
                  <span className="sr-only">{status.label}</span>
                </span>
                {account.ownerClaimPending && (
                  <span className="sidebar-channel-badge">
                    {t("channels.status.pendingVerification")}
                  </span>
                )}
                {active && (
                  <Check
                    size={14}
                    className="dialogue-channel-switcher-check"
                    aria-hidden="true"
                  />
                )}
              </Button>
            );
          })
        )}
        {hasMore && (
          <Button
            variant="ghost"
            size="xs"
            type="button"
            className="dialogue-channel-switcher-more"
            disabled={loadingMore}
            onClick={() => void loadMore()}
          >
            {loadingMore
              ? t("channels.action.loadingMore")
              : t("channels.action.loadMore")}
          </Button>
        )}
      </div>
      <div className="dialogue-channel-switcher-divider" role="separator" />
      <Button
        variant="ghost"
        size="sm"
        type="button"
        className="dialogue-channel-switcher-item dialogue-channel-switcher-add justify-start"
        data-switcher-add-channel="true"
        onClick={() => {
          onClose();
          onAddChannel();
        }}
      >
        <Plus size={15} aria-hidden="true" />
        <span>{t("channels.action.connect")}</span>
      </Button>
    </>
  );
}

/**
 * In-app channel switcher popover mounted inside Dialogue's topbar breadcrumb.
 * `DialogueChannelSwitcherMenu` mounts strictly while open, preserving zero-read-when-closed.
 */
export function DialogueChannelSwitcher({
  mainProjectId,
  revision,
  selectedConversationId,
  onSelectMain,
  onSelectChannel,
  onAddChannel,
  label,
  triggerTitle,
  triggerClassName = "icon-button composer-more dialogue-channel-switcher-trigger",
  triggerContent,
}: {
  revision: number;
  selectedConversationId: string | null;
  onSelectMain: () => void;
  onSelectChannel: (account: ChannelAccountView) => void;
  onAddChannel: () => void;
  mainProjectId?: string;
  label?: string;
  triggerTitle?: string;
  triggerClassName?: string;
  triggerContent?: ReactNode;
}) {
  useLocale();
  const resolvedLabel = label ?? t("channels.switcher.triggerLabel");
  const copy = useCopyReference();
  const mainLink = mainProjectId && !selectedConversationId
    ? copy({ kind: "conversation", projectId: mainProjectId, id: mainProjectId })
    : null;
  return (
    <ComposerOptions
      below
      align="start"
      label={resolvedLabel}
      triggerTitle={triggerTitle}
      menuLabel={t("channels.switcher.menuLabel")}
      triggerIcon={
        triggerContent ?? <ChevronDown size={15} aria-hidden="true" />
      }
      triggerClassName={triggerClassName}
      menuClassName="dialogue-channel-switcher-menu"
      options={mainLink ? [{ ...mainLink, label: t("channels.switcher.copyChatLink") }] : []}
      content={(close) => (
        <DialogueChannelSwitcherMenu
          revision={revision}
          selectedConversationId={selectedConversationId}
          onSelectMain={onSelectMain}
          onSelectChannel={onSelectChannel}
          onAddChannel={onAddChannel}
          onClose={close}
        />
      )}
    />
  );
}
