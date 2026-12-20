import type { channelsZh } from "../zh/channels.js";

export const channelsEn: Readonly<Record<keyof typeof channelsZh, string>> = {
    // Brand metadata & credential fields
    "channels.brand.wechat.name": "WeChat",
    "channels.brand.wechat.tierLabel": "QR login · OpenClaw protocol",
    "channels.brand.wechat.summary":
      "Chat directly with the Agent on WeChat with text and image support.",
    "channels.brand.wechat.ownerClaimGuide":
      "Send the verification code below from your WeChat to the newly connected account to confirm it's you:",

    "channels.brand.feishu.name": "Feishu",
    "channels.brand.feishu.tierLabel": "Feishu Bot",
    "channels.brand.feishu.summary":
      "Direct-message the Agent in Feishu with real-time streaming replies.",
    "channels.brand.feishu.appSecretPlaceholder": "Enter Feishu App Secret",
    "channels.brand.feishu.ownerClaimGuide":
      "Find this bot in Feishu and send the verification code below to confirm it's you:",

    "channels.brand.wecom.name": "WeCom",
    "channels.brand.wecom.tierLabel": "WeCom Bot",
    "channels.brand.wecom.summary":
      "Chat with the Agent in WeCom and stay synced on your work.",
    "channels.brand.wecom.botIdPlaceholder": "Enter bot Bot ID",
    "channels.brand.wecom.secretPlaceholder": "Enter bot Secret",
    "channels.brand.wecom.ownerClaimGuide":
      "Send the verification code below to this bot in WeCom to confirm it's you:",

    "channels.brand.dingtalk.name": "DingTalk",
    "channels.brand.dingtalk.tierLabel": "DingTalk Bot",
    "channels.brand.dingtalk.summary":
      "Direct-message the Agent in DingTalk with real-time streaming replies.",
    "channels.brand.dingtalk.clientSecretPlaceholder":
      "Enter DingTalk Client Secret",
    "channels.brand.dingtalk.ownerClaimGuide":
      "Send the verification code below to this bot in DingTalk to confirm it's you:",

    "channels.brand.telegram.summary":
      "Direct-message the Agent anytime on Telegram.",
    "channels.brand.telegram.botTokenHint":
      "Get this from @BotFather on Telegram using /newbot.",
    "channels.brand.telegram.ownerClaimGuide":
      "Open your bot in Telegram and send the verification code below to confirm your identity:",

    "channels.brand.discord.summary": "Chat with the Agent via Discord DMs.",
    "channels.brand.discord.botTokenPlaceholder": "Enter Discord Bot Token",
    "channels.brand.discord.botTokenHint":
      "Make sure Message Content Intent is enabled in the Developer Portal.",
    "channels.brand.discord.ownerClaimGuide":
      "Send the verification code below to your bot in Discord to confirm your identity:",

    // Account status labels
    "channels.status.pendingVerification": "Unverified",
    "channels.status.online": "Connected",
    "channels.status.connecting": "Connecting",
    "channels.status.reconnecting": "Reconnecting",
    "channels.status.authExpired": "Sign-in expired",
    "channels.status.error": "Error",
    "channels.status.paused": "Paused",
    "channels.status.stopped": "Stopped",

    // Delivery error explanations
    "channels.deliveryError.wechatAuthExpired":
      "WeChat sign-in expired. Scan the QR code to sign in again.",
    "channels.deliveryError.wechatRejected":
      "WeChat rejected this message.",
    "channels.deliveryError.wechatConnectFailed":
      "Not connected to WeChat. Check your network.",
    "channels.deliveryError.wechatAttachmentUploadFailed":
      "Attachment upload failed, so this reply was not sent. Ask the agent to send it again.",
    "channels.deliveryError.wechatAttachmentUploadNetwork":
      "Network interrupted while uploading attachments, so this reply was not sent. Ask the agent to send it again shortly.",
    "channels.deliveryError.wechatAttachmentUnavailable":
      "The staged attachment is no longer available, so this reply was not sent. Ask the agent to send it again.",
    "channels.deliveryError.wechatAttachmentRejected":
      "WeChat rejected this attachment. Ask the agent to send it again.",
    "channels.deliveryError.wechatAttachmentConnectFailed":
      "Not connected to WeChat while sending attachments. Check your network and ask the agent to send it again.",
    "channels.deliveryError.dispatchDisabled":
      "Channel settings changed before sending; message was not sent.",
    "channels.deliveryError.replyContextUnavailable":
      "Send a message in WeChat first to restore sync, then try again.",
    "channels.deliveryError.windowExpired":
      "The 24-hour reply window has expired. Wait for a new message and try again.",
    "channels.deliveryError.offline": "Channel is not currently connected.",
    "channels.deliveryError.paused": "Channel connection is paused.",
    "channels.deliveryError.authExpired":
      "Sign-in expired. Scan the QR code to sign in again.",
    "channels.deliveryError.rateLimited":
      "Sending too quickly. Please try again shortly.",
    "channels.deliveryError.network":
      "Unstable network connection. Please try again shortly.",
    "channels.deliveryError.permissionDenied":
      "Insufficient bot permissions. Check your configuration.",
    "channels.deliveryError.payloadTooLarge":
      "Reply exceeds this platform's single-message size limit.",
    "channels.deliveryError.runtimeEventMissing":
      "The original reply content is no longer available.",
    "channels.deliveryError.default":
      "Unable to sync right now. Please try again shortly.",

    // Common channel actions & labels
    "channels.action.connect": "Connect channel",
    "channels.action.connectFull": "Connect channel",
    "channels.action.connectFirst": "Connect your first channel",
    "channels.action.rename": "Rename",
    "channels.action.renameChannel": "Rename channel",
    "channels.action.renameAccount": "Rename {name}",
    "channels.action.completeVerification": "Verify identity",
    "channels.action.viewVerifyGuide": "View verification guide",
    "channels.action.reloginOrUpdate": "Sign in again / Update credentials",
    "channels.action.resumeConnection": "Resume connection",
    "channels.action.reconnect": "Reconnect",
    "channels.action.pauseConnection": "Pause connection",
    "channels.action.settings": "Channel settings",
    "channels.action.unbind": "Disconnect",
    "channels.action.cancelUnbind": "Cancel disconnect",
    "channels.action.confirmUnbind": "Confirm disconnect",
    "channels.action.unbinding": "Disconnecting…",
    "channels.action.cancel": "Cancel",
    "channels.action.close": "Close",
    "channels.action.back": "Back",
    "channels.action.backPrev": "Back",
    "channels.action.backToQr": "Back to QR code",
    "channels.action.openChat": "Open chat",
    "channels.action.loadingMore": "Loading…",
    "channels.action.loadMore": "Load more channels",
    "channels.action.copy": "Copy",
    "channels.action.copied": "Copied",

    // Shared errors & states
    "channels.error.loadList": "Failed to load messaging channels.",
    "channels.error.loadMore": "Failed to load more channels.",
    "channels.error.readStatus": "Failed to load channel status.",
    "channels.error.rename": "Failed to rename.",
    "channels.error.renameChannel": "Failed to rename channel.",
    "channels.error.updateStatus": "Failed to update channel status.",
    "channels.error.updateSettings": "Failed to update channel settings.",
    "channels.error.unbind": "Failed to disconnect channel.",
    "channels.error.serviceNotEnabled":
      "Messaging channels service is not enabled yet.",
    "channels.error.resumeSync": "Failed to resume sync.",

    // QR code component
    "channels.qr.defaultLabel": "QR sign-in code",
    "channels.qr.renderFailed":
      "Couldn't render this QR code. Refresh to try again.",

    // Dialogue sidebar channel list
    "channels.list.regionLabel": "Messaging channels",
    "channels.list.loading": "Loading messaging channels…",
    "channels.list.empty": "No external channels connected yet",

    // Dialogue topbar channel switcher
    "channels.switcher.mainChat": "Main chat",
    "channels.switcher.connectedRegionLabel": "Connected channels",
    "channels.switcher.loading": "Loading channels…",
    "channels.switcher.triggerLabel": "Switch or connect channel",
    "channels.switcher.menuLabel": "Chat channels",
    "channels.switcher.copyChatLink": "Copy chat link",

    // Channel thread banner & composer hint
    "channels.banner.moreActionsLabel": "More channel actions",
    "channels.banner.actionsMenuLabel": "Channel actions",
    "channels.banner.syncRepliesTo": "Sync replies to {name}",
    "channels.banner.unbindDescription":
      "Disconnect \"{name}\"? Past chats will remain in your workspace, but new messages will no longer be sent or received.",
    "channels.hint.unverified": "Identity not yet verified",
    "channels.hint.paused": "Connection paused",
    "channels.hint.authExpired": "Sign-in expired",
    "channels.hint.connecting": "Connecting to {name}…",
    "channels.hint.error": "{name} connection error",
    "channels.hint.unsynced": "Not synced to {name}",
    "channels.hint.tooltipVerify": "Click to verify your {name} identity",
    "channels.hint.tooltipRelogin": "Click to sign in to {name} again",
    "channels.hint.tooltipResume": "Click to resume {name} connection",
    "channels.hint.tooltipReconnectWithError":
      "{error} (Click to reconnect {name})",
    "channels.hint.tooltipReconnect": "Click to reconnect {name}",
    "channels.hint.tooltipResync": "Click to resume syncing replies to {name}",

    // Settings channels section
    "channels.settings.panelLabel": "Messaging channels settings",
    "channels.settings.title": "Messaging channels",
    "channels.settings.description":
      "Manage connected WeChat, Feishu, WeCom, DingTalk, Telegram, and Discord accounts. Rename accounts, adjust sync settings, or open a chat anytime.",
    "channels.settings.loading": "Loading connected channels…",
    "channels.settings.empty": "No external messaging channels connected yet.",
    "channels.settings.doubleClickRename": "Double-click to rename",
    "channels.settings.unverifiedSub":
      "Pending verification (external messages won't enter Chat until verified)",
    "channels.settings.verifiedSub": "Identity verified",
    "channels.settings.syncDesktopReplies": "Sync desktop replies to {name}",

    // Onboarding dialog
    "channels.onboarding.titleChoose": "Connect messaging channel",
    "channels.onboarding.titleQr": "Scan to connect {name}",
    "channels.onboarding.titleCredentials": "Configure {name} credentials",
    "channels.onboarding.titleClaim": "Verify your {name} identity",
    "channels.onboarding.closeAriaLabel": "Close connection wizard",
    "channels.onboarding.chooseDescription":
      "Connect your messaging apps to Chat. Each channel keeps its own message history while sharing all of your context and memory.",
    "channels.onboarding.unavailableFallback":
      "No available channel gateway was found in this environment. Finish configuring it to enable channels.",
    "channels.onboarding.supportedListLabel": "Supported external channels",
    "channels.onboarding.modeQr": "QR login",
    "channels.onboarding.modeCredentials": "Bot token",
    "channels.onboarding.qrGenerating": "Generating {name} QR code…",
    "channels.onboarding.qrImageLabel": "{name} sign-in QR code",
    "channels.onboarding.qrExpiredShort": "QR code expired",
    "channels.onboarding.qrFetching": "Fetching QR code…",
    "channels.onboarding.qrReady": "Scan the QR code above with {name} on your phone",
    "channels.onboarding.qrScanned":
      "Scanned. Please confirm authorization on your phone",
    "channels.onboarding.qrScannedWithHint":
      "Scanned. Please confirm authorization on your phone ({hint})",
    "channels.onboarding.qrVerifyRetry":
      "Verification code didn't match. Enter the 6-digit code shown on your phone again.",
    "channels.onboarding.qrVerifyPrompt":
      "WeChat security check: enter the verification code shown on your phone",
    "channels.onboarding.qrExpired": "QR code expired. Refresh to try again.",
    "channels.onboarding.qrFailed":
      "Sign-in failed. Refresh the QR code and try again.",
    "channels.onboarding.openAuthPage": "Open authorization page in browser",
    "channels.onboarding.wechatProtocolNote":
      "Morphz connects locally to WeChat using the OpenClaw protocol. Seeing \"OpenClaw\" on the confirmation screen is expected—just tap Confirm. Your chats stay in your local workspace.",
    "channels.onboarding.verifyCodeLabel": "Phone verification code",
    "channels.onboarding.verifyCodePlaceholder": "Enter numeric code",
    "channels.onboarding.verifySubmitting": "Submitting…",
    "channels.onboarding.verifySubmit": "Submit",
    "channels.onboarding.refreshQr": "Refresh QR code",
    "channels.onboarding.switchToManualCredentials":
      "Connect manually with your own developer credentials",
    "channels.onboarding.hideField": "Hide {label}",
    "channels.onboarding.showField": "Show {label}",
    "channels.onboarding.claimDescriptionPrefix": "Account",
    "channels.onboarding.claimDescriptionSuffix":
      "is connected. Until you verify your identity, messages from strangers won't enter your Chat or memory.",
    "channels.onboarding.claimCodeExpired": "Expired (generate a new code)",
    "channels.onboarding.refreshClaimCode": "Refresh code",
    "channels.onboarding.claimWaitingPrefix":
      "Waiting for your verification code (send the 6-digit code directly or",
    "channels.onboarding.claimWaitingCode": "/bind <code>",
    "channels.onboarding.claimWaitingSuffix": ")…",
    "channels.onboarding.manualClaimToggle":
      "Know your Peer ID / OpenID? Bind manually",
    "channels.onboarding.manualPeerIdLabel":
      "Your platform Peer ID (e.g. open_id / user_id)",
    "channels.onboarding.manualPeerIdPlaceholder": "e.g. ou_xxx or 123456789",
    "channels.onboarding.binding": "Binding…",
    "channels.onboarding.confirmBind": "Confirm binding",
    "channels.onboarding.verifyingAndConnecting": "Verifying & connecting…",
    "channels.onboarding.verifyAndConnect": "Verify & connect",
    "channels.onboarding.verifyLaterAndClose": "Verify later & close",
    "channels.onboarding.errorAccountMissing":
      "Signed in, but the account record isn't available yet. Refresh shortly to check.",
    "channels.onboarding.errorGetDetails":
      "Failed to load connected channel details.",
    "channels.onboarding.errorGenerateQr":
      "Failed to generate sign-in QR code. Please try again.",
    "channels.onboarding.errorStartQr": "Failed to start QR sign-in.",
    "channels.onboarding.errorVerifyCredentials":
      "Credential verification failed. Check your entries and try again.",
    "channels.onboarding.errorLoginExpired":
      "Sign-in expired. Refresh the QR code and try again.",
    "channels.onboarding.errorVerifyCodeRequired":
      "Enter the verification code shown on your phone.",
    "channels.onboarding.errorSubmitVerifyCode":
      "Failed to submit verification code. Please try again.",
    "channels.onboarding.errorFieldRequired": "Enter {label}.",
    "channels.onboarding.errorConnectCredentials":
      "Credential verification failed. Check your entries and try again.",
    "channels.onboarding.errorRefreshClaimCode":
      "Failed to refresh verification code.",
    "channels.onboarding.errorPeerIdRequired": "Enter your account's Peer ID.",
    "channels.onboarding.errorManualClaim":
      "Manual binding failed. Check the revision or try again.",
    "channels.onboarding.errorCopyCode":
      "Copy failed. Select and copy the verification code manually.",
  };
