import type {
  ChannelAccountView,
  ChannelKind,
} from "../../../../packages/core/src/channels.js";
import { t } from "../i18n/index.js";

export type ChannelCredentialField = {
  key:
    | "bot_token"
    | "app_id"
    | "app_secret"
    | "client_id"
    | "client_secret"
    | "bot_id"
    | "secret";
  label: string;
  placeholder: string;
  secret?: boolean;
  hint?: string;
};

export type ChannelUiMeta = {
  kind: ChannelKind;
  name: string;
  tierLabel: string;
  summary: string;
  defaultLoginMode: "qr" | "credentials";
  supportsManualCredentials: boolean;
  credentialFields: ChannelCredentialField[];
  ownerClaimGuide: string;
};

export function getChannelUiMeta(channel: ChannelKind): ChannelUiMeta {
  switch (channel) {
    case "wechat":
      return {
        kind: "wechat",
        name: t("channels.brand.wechat.name"),
        tierLabel: t("channels.brand.wechat.tierLabel"),
        summary: t("channels.brand.wechat.summary"),
        defaultLoginMode: "qr",
        supportsManualCredentials: false,
        credentialFields: [],
        ownerClaimGuide: t("channels.brand.wechat.ownerClaimGuide"),
      };
    case "feishu":
      return {
        kind: "feishu",
        name: t("channels.brand.feishu.name"),
        tierLabel: t("channels.brand.feishu.tierLabel"),
        summary: t("channels.brand.feishu.summary"),
        defaultLoginMode: "qr",
        supportsManualCredentials: true,
        credentialFields: [
          {
            key: "app_id",
            label: "App ID",
            placeholder: "cli_...",
          },
          {
            key: "app_secret",
            label: "App Secret",
            placeholder: t("channels.brand.feishu.appSecretPlaceholder"),
            secret: true,
          },
        ],
        ownerClaimGuide: t("channels.brand.feishu.ownerClaimGuide"),
      };
    case "wecom":
      return {
        kind: "wecom",
        name: t("channels.brand.wecom.name"),
        tierLabel: t("channels.brand.wecom.tierLabel"),
        summary: t("channels.brand.wecom.summary"),
        defaultLoginMode: "qr",
        supportsManualCredentials: true,
        credentialFields: [
          {
            key: "bot_id",
            label: "Bot ID",
            placeholder: t("channels.brand.wecom.botIdPlaceholder"),
          },
          {
            key: "secret",
            label: "Secret",
            placeholder: t("channels.brand.wecom.secretPlaceholder"),
            secret: true,
          },
        ],
        ownerClaimGuide: t("channels.brand.wecom.ownerClaimGuide"),
      };
    case "dingtalk":
      return {
        kind: "dingtalk",
        name: t("channels.brand.dingtalk.name"),
        tierLabel: t("channels.brand.dingtalk.tierLabel"),
        summary: t("channels.brand.dingtalk.summary"),
        defaultLoginMode: "qr",
        supportsManualCredentials: true,
        credentialFields: [
          {
            key: "client_id",
            label: "Client ID (AppKey)",
            placeholder: "ding...",
          },
          {
            key: "client_secret",
            label: "Client Secret (AppSecret)",
            placeholder: t("channels.brand.dingtalk.clientSecretPlaceholder"),
            secret: true,
          },
        ],
        ownerClaimGuide: t("channels.brand.dingtalk.ownerClaimGuide"),
      };
    case "telegram":
      return {
        kind: "telegram",
        name: "Telegram",
        tierLabel: "Telegram Bot",
        summary: t("channels.brand.telegram.summary"),
        defaultLoginMode: "credentials",
        supportsManualCredentials: true,
        credentialFields: [
          {
            key: "bot_token",
            label: "Bot Token",
            placeholder: "123456789:AA...",
            secret: true,
            hint: t("channels.brand.telegram.botTokenHint"),
          },
        ],
        ownerClaimGuide: t("channels.brand.telegram.ownerClaimGuide"),
      };
    case "discord":
      return {
        kind: "discord",
        name: "Discord",
        tierLabel: "Discord Bot",
        summary: t("channels.brand.discord.summary"),
        defaultLoginMode: "credentials",
        supportsManualCredentials: true,
        credentialFields: [
          {
            key: "bot_token",
            label: "Bot Token",
            placeholder: t("channels.brand.discord.botTokenPlaceholder"),
            secret: true,
            hint: t("channels.brand.discord.botTokenHint"),
          },
        ],
        ownerClaimGuide: t("channels.brand.discord.ownerClaimGuide"),
      };
  }
}

export const CHANNEL_UI_META: Record<ChannelKind, ChannelUiMeta> = {
  get wechat() {
    return getChannelUiMeta("wechat");
  },
  get feishu() {
    return getChannelUiMeta("feishu");
  },
  get wecom() {
    return getChannelUiMeta("wecom");
  },
  get dingtalk() {
    return getChannelUiMeta("dingtalk");
  },
  get telegram() {
    return getChannelUiMeta("telegram");
  },
  get discord() {
    return getChannelUiMeta("discord");
  },
};

export type ChannelStatusTone =
  | "online"
  | "reconnecting"
  | "warning"
  | "error"
  | "muted";

export function channelStatusPresentation(account: ChannelAccountView): {
  label: string;
  tone: ChannelStatusTone;
} {
  if (!account.ownerPeerId || account.ownerClaimPending) {
    return { label: t("channels.status.pendingVerification"), tone: "warning" };
  }
  switch (account.status) {
    case "online":
      return { label: t("channels.status.online"), tone: "online" };
    case "connecting":
      return { label: t("channels.status.connecting"), tone: "reconnecting" };
    case "reconnecting":
      return { label: t("channels.status.reconnecting"), tone: "reconnecting" };
    case "auth_expired":
      return { label: t("channels.status.authExpired"), tone: "error" };
    case "error":
      return { label: t("channels.status.error"), tone: "error" };
    case "paused":
      return { label: t("channels.status.paused"), tone: "muted" };
    case "stopped":
      return { label: t("channels.status.stopped"), tone: "muted" };
  }
}

export function deliveryErrorExplanation(errorClass: string | null): string {
  if (
    errorClass &&
    /^(?:send|media-upload|media-send)-rejected:ilink=-14(?::|$)/.test(
      errorClass,
    )
  )
    return t("channels.deliveryError.wechatAuthExpired");
  if (errorClass?.startsWith("media-credentials-unavailable"))
    return t("channels.deliveryError.wechatAuthExpired");
  if (
    errorClass?.startsWith("media-upload-connect-failed") ||
    errorClass?.startsWith("media-upload-timeout") ||
    errorClass?.startsWith("media-cdn-connect-failed") ||
    errorClass?.startsWith("media-cdn-timeout")
  )
    return t("channels.deliveryError.wechatAttachmentUploadNetwork");
  if (
    errorClass?.startsWith("media-upload-") ||
    errorClass?.startsWith("media-cdn-")
  )
    return t("channels.deliveryError.wechatAttachmentUploadFailed");
  if (errorClass?.startsWith("attachment-read-failed"))
    return t("channels.deliveryError.wechatAttachmentUnavailable");
  if (errorClass?.startsWith("media-send-rejected:"))
    return t("channels.deliveryError.wechatAttachmentRejected");
  if (errorClass?.startsWith("media-send-connect-failed"))
    return t("channels.deliveryError.wechatAttachmentConnectFailed");
  const normalized = errorClass
    ? errorClass.replace(/:with-attachments$/, "")
    : null;
  if (normalized?.startsWith("send-rejected:"))
    return t("channels.deliveryError.wechatRejected");
  if (normalized?.startsWith("send-connect-failed"))
    return t("channels.deliveryError.wechatConnectFailed");
  switch (normalized) {
    case "dispatch-disabled":
      return t("channels.deliveryError.dispatchDisabled");
    case "reply-context-unavailable":
    case "context_token_missing":
    case "context_token_expired":
    case "no_context_token":
      return t("channels.deliveryError.replyContextUnavailable");
    case "wecom_window_expired":
    case "active_window_expired":
      return t("channels.deliveryError.windowExpired");
    case "channel_stopped":
    case "account_offline":
      return t("channels.deliveryError.offline");
    case "paused":
      return t("channels.deliveryError.paused");
    case "unauthorized":
    case "auth_expired":
      return t("channels.deliveryError.authExpired");
    case "rate_limited":
      return t("channels.deliveryError.rateLimited");
    case "network":
      return t("channels.deliveryError.network");
    case "permission_denied":
      return t("channels.deliveryError.permissionDenied");
    case "payload_too_large":
      return t("channels.deliveryError.payloadTooLarge");
    case "runtime_event_missing":
      return t("channels.deliveryError.runtimeEventMissing");
    default:
      return t("channels.deliveryError.default");
  }
}

/**
 * Monochrome official brand vectors styled with `currentColor` so sidebar rows,
 * thread banners, glass hover pills, and onboarding cards inherit Morphz's frosted monochrome look.
 */
export function ChannelBrandIcon({
  channel,
  size = 16,
  className = "",
}: {
  channel: ChannelKind;
  size?: number;
  className?: string;
}) {
  const baseClass = className ? `shrink-0 ${className}` : "shrink-0";
  const shared = {
    width: size,
    height: size,
    className: baseClass,
    "aria-hidden": true as const,
    focusable: false as const,
  };

  switch (channel) {
    case "wechat":
      return (
        <svg {...shared} viewBox="0 0 24 24" fill="currentColor">
          <path d="M8.691 2.188C3.891 2.188 0 5.476 0 9.53c0 2.212 1.17 4.203 3.002 5.55a.59.59 0 0 1 .213.665l-.39 1.48c-.019.07-.048.141-.048.213 0 .163.13.295.29.295a.326.326 0 0 0 .167-.054l1.903-1.114a.864.864 0 0 1 .717-.098 10.16 10.16 0 0 0 2.837.403c.276 0 .543-.027.811-.05-.857-2.578.157-4.972 1.932-6.446 1.703-1.415 3.882-1.98 5.853-1.838-.576-3.583-4.196-6.348-8.596-6.348zM5.785 5.991c.642 0 1.162.529 1.162 1.18a1.17 1.17 0 0 1-1.162 1.178A1.17 1.17 0 0 1 4.623 7.17c0-.651.52-1.18 1.162-1.18zm5.813 0c.642 0 1.162.529 1.162 1.18a1.17 1.17 0 0 1-1.162 1.178 1.17 1.17 0 0 1-1.162-1.178c0-.651.52-1.18 1.162-1.18zm5.34 2.867c-1.797-.052-3.746.512-5.28 1.786-1.72 1.428-2.687 3.72-1.78 6.22.942 2.453 3.666 4.229 6.884 4.229.826 0 1.622-.12 2.361-.336a.722.722 0 0 1 .598.082l1.584.926a.272.272 0 0 0 .14.047c.134 0 .24-.111.24-.247 0-.06-.023-.12-.038-.177l-.327-1.233a.582.582 0 0 1-.023-.156.49.49 0 0 1 .201-.398C23.024 18.48 24 16.82 24 14.98c0-3.21-2.931-5.837-6.656-6.088V8.89c-.135-.01-.27-.027-.407-.03zm-2.53 3.274c.535 0 .969.44.969.982a.976.976 0 0 1-.969.983.976.976 0 0 1-.969-.983c0-.542.434-.982.97-.982zm4.844 0c.535 0 .969.44.969.982a.976.976 0 0 1-.969.983.976.976 0 0 1-.969-.983c0-.542.434-.982.969-.982z" />
        </svg>
      );
    case "wecom":
      return (
        <svg {...shared} viewBox="0 0 24 24" fill="currentColor">
          <path d="m17.326 8.158l-.003-.007a6.6 6.6 0 0 0-1.178-1.674c-1.266-1.307-3.067-2.19-5.102-2.417a9.3 9.3 0 0 0-2.124 0h-.001c-2.061.228-3.882 1.107-5.14 2.405a6.7 6.7 0 0 0-1.194 1.682A5.7 5.7 0 0 0 2 10.657c0 1.106.332 2.218.988 3.201l.006.01c.391.594 1.092 1.39 1.637 1.83l.983.793l-.208.875l.527-.267l.708-.358l.761.225c.467.137.955.227 1.517.29h.005q.515.06 1.026.059c.355 0 .724-.02 1.095-.06a9 9 0 0 0 1.346-.258c.095.7.43 1.337.932 1.81c-.658.208-1.352.358-2.061.436c-.442.048-.883.072-1.312.072q-.627 0-1.253-.072a10.7 10.7 0 0 1-1.861-.36l-2.84 1.438s-.29.131-.44.131c-.418 0-.702-.285-.702-.704c0-.252.067-.598.128-.84l.394-1.653c-.728-.586-1.563-1.544-2.052-2.287A7.76 7.76 0 0 1 0 10.658a7.7 7.7 0 0 1 .787-3.39a8.7 8.7 0 0 1 1.551-2.19c1.61-1.665 3.878-2.73 6.359-3.006a11.3 11.3 0 0 1 2.565 0c2.47.275 4.712 1.353 6.323 3.017a8.6 8.6 0 0 1 1.539 2.192c.466.945.769 1.937.769 2.978a3.06 3.06 0 0 0-2-.005c-.001-.644-.189-1.329-.564-2.09zm4.125 6.977l-.024-.024l-.024-.018l-.024-.018l-.096-.095a4.24 4.24 0 0 1-1.169-2.192q0-.038-.006-.075l-.006-.056l-.035-.144a1.3 1.3 0 0 0-.358-.61a1.386 1.386 0 0 0-1.957 0a1.4 1.4 0 0 0 0 1.963c.191.191.418.311.668.371c.024.012.06.012.084.012q.019 0 .041.006q.023.005.042.006a4.24 4.24 0 0 1 2.231 1.186c.048.048.096.095.131.143a.323.323 0 0 0 .466 0a.35.35 0 0 0 .036-.455m-1.05 4.37l-.025.025c-.119.096-.31.096-.453-.036a.326.326 0 0 1 0-.467c.047-.036.094-.083.141-.13l.002-.002a4.27 4.27 0 0 0 1.187-2.28q.005-.024.006-.043c0-.024 0-.06.012-.084a1.386 1.386 0 0 1 2.326-.67a1.4 1.4 0 0 1 0 1.964c-.167.18-.382.299-.608.359l-.143.036l-.057.005q-.035.006-.075.007a4.2 4.2 0 0 0-2.183 1.173l-.095.096q-.009.01-.018.024t-.018.024m-4.392-1.053l.024.024l.024.018q.015.009.024.018l.096.096a4.25 4.25 0 0 1 1.169 2.19q0 .04.006.076q.005.03.006.057l.035.143c.06.228.18.443.358.611c.537.539 1.42.539 1.957 0a1.4 1.4 0 0 0 0-1.964a1.4 1.4 0 0 0-.668-.371c-.024-.012-.06-.012-.084-.012q-.018 0-.041-.006l-.042-.006a4.25 4.25 0 0 1-2.231-1.185a1.4 1.4 0 0 1-.131-.144a.323.323 0 0 0-.466 0a.325.325 0 0 0-.036.455m1.039-4.358l.024-.024a.32.32 0 0 1 .453.035a.326.326 0 0 1 0 .467c-.047.036-.094.083-.141.13l-.002.002a4.27 4.27 0 0 0-1.187 2.281l-.006.042c0 .024 0 .06-.012.084a1.386 1.386 0 0 1-2.326.67a1.4 1.4 0 0 1 0-1.963c.166-.18.381-.3.608-.36l.143-.035q.026 0 .056-.006q.037-.005.075-.006a4.2 4.2 0 0 0 2.183-1.174l.096-.095l.018-.025z" />
        </svg>
      );
    case "feishu":
      return (
        <svg {...shared} viewBox="0 0 48 48" fill="none">
          <path
            stroke="currentColor"
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth="4"
            d="M17 29c4 0 8-2.066 11-5.593C36 14 41.424 16.817 44 18c-5.5 3-3.5 11.623-11 18c-4.618 3.926-9.506 5.014-14 5c-6.477-.02-12.138-3.236-15-5.594V17"
          />
          <path
            fill="currentColor"
            d="M5.648 15.867a2 2 0 1 0-3.296 2.266zM36.002 35.73a2 2 0 0 0-2.004-3.462zM2.352 18.133c2.892 4.206 8.447 10.011 14.535 14.09c3.047 2.044 6.33 3.723 9.562 4.51c3.246.789 6.596.71 9.553-1.002l-2.004-3.462c-1.793 1.038-4.005 1.209-6.603.577c-2.612-.636-5.454-2.05-8.282-3.945c-5.662-3.795-10.856-9.24-13.465-13.034z"
          />
          <path
            stroke="currentColor"
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth="4"
            d="M33.595 17c-.755-2.297-2.74-7.06-6-10h-16C15.217 10.676 23 16 27 24"
          />
        </svg>
      );
    case "dingtalk":
      return (
        <svg {...shared} viewBox="0 0 1024 1024" fill="currentColor">
          <path d="M573.7 252.5C422.5 197.4 201.3 96.7 201.3 96.7c-15.7-4.1-17.9 11.1-17.9 11.1c-5 61.1 33.6 160.5 53.6 182.8c19.9 22.3 319.1 113.7 319.1 113.7S326 357.9 270.5 341.9c-55.6-16-37.9 17.8-37.9 17.8c11.4 61.7 64.9 131.8 107.2 138.4c42.2 6.6 220.1 4 220.1 4s-35.5 4.1-93.2 11.9c-42.7 5.8-97 12.5-111.1 17.8c-33.1 12.5 24 62.6 24 62.6c84.7 76.8 129.7 50.5 129.7 50.5c33.3-10.7 61.4-18.5 85.2-24.2L565 743.1h84.6L603 928l205.3-271.9H700.8l22.3-38.7c.3.5.4.8.4.8S799.8 496.1 829 433.8l.6-1h-.1c5-10.8 8.6-19.7 10-25.8c17-71.3-114.5-99.4-265.8-154.5" />
        </svg>
      );
    case "telegram":
      return (
        <svg {...shared} viewBox="0 0 24 24" fill="currentColor">
          <path d="M11.944 0A12 12 0 0 0 0 12a12 12 0 0 0 12 12 12 12 0 0 0 12-12A12 12 0 0 0 12 0a12 12 0 0 0-.056 0zm4.962 7.224c.1-.002.321.023.465.14a.506.506 0 0 1 .171.325c.016.093.036.306.02.472-.18 1.898-.962 6.502-1.36 8.627-.168.9-.499 1.201-.82 1.23-.696.065-1.225-.46-1.9-.902-1.056-.693-1.653-1.124-2.678-1.8-1.185-.78-.417-1.21.258-1.91.177-.184 3.247-2.977 3.307-3.23.007-.032.014-.15-.056-.212s-.174-.041-.249-.024c-.106.024-1.793 1.14-5.061 3.345-.48.33-.913.49-1.302.48-.428-.008-1.252-.241-1.865-.44-.752-.245-1.349-.374-1.297-.789.027-.216.325-.437.893-.663 3.498-1.524 5.83-2.529 6.998-3.014 3.332-1.386 4.025-1.627 4.476-1.635z" />
        </svg>
      );
    case "discord":
      return (
        <svg {...shared} viewBox="0 0 24 24" fill="currentColor">
          <path d="M20.317 4.3698a19.7913 19.7913 0 00-4.8851-1.5152.0741.0741 0 00-.0785.0371c-.211.3753-.4447.8648-.6083 1.2495-1.8447-.2762-3.68-.2762-5.4868 0-.1636-.3933-.4058-.8742-.6177-1.2495a.077.077 0 00-.0785-.037 19.7363 19.7363 0 00-4.8852 1.515.0699.0699 0 00-.0321.0277C.5334 9.0458-.319 13.5799.0992 18.0578a.0824.0824 0 00.0312.0561c2.0528 1.5076 4.0413 2.4228 5.9929 3.0294a.0777.0777 0 00.0842-.0276c.4616-.6304.8731-1.2952 1.226-1.9942a.076.076 0 00-.0416-.1057c-.6528-.2476-1.2743-.5495-1.8722-.8923a.077.077 0 01-.0076-.1277c.1258-.0943.2517-.1923.3718-.2914a.0743.0743 0 01.0776-.0105c3.9278 1.7933 8.18 1.7933 12.0614 0a.0739.0739 0 01.0785.0095c.1202.099.246.1981.3728.2924a.077.077 0 01-.0066.1276 12.2986 12.2986 0 01-1.873.8914.0766.0766 0 00-.0407.1067c.3604.698.7719 1.3628 1.225 1.9932a.076.076 0 00.0842.0286c1.961-.6067 3.9495-1.5219 6.0023-3.0294a.077.077 0 00.0313-.0552c.5004-5.177-.8382-9.6739-3.5485-13.6604a.061.061 0 00-.0312-.0286zM8.02 15.3312c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9555-2.4189 2.157-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.9555 2.4189-2.1569 2.4189zm7.9748 0c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9554-2.4189 2.1569-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.946 2.4189-2.1568 2.4189Z" />
        </svg>
      );
  }
}
