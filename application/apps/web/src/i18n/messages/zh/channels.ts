export const channelsZh = {
    // Brand metadata & credential fields
    "channels.brand.wechat.name": "微信",
    "channels.brand.wechat.tierLabel": "扫码登录 · OpenClaw 协议",
    "channels.brand.wechat.summary": "用手机微信直接与智能体对话，支持文字与图片消息。",
    "channels.brand.wechat.ownerClaimGuide":
      "请用你的微信给刚绑定的账号发送以下验证码，确认这是你本人：",

    "channels.brand.feishu.name": "飞书",
    "channels.brand.feishu.tierLabel": "飞书机器人",
    "channels.brand.feishu.summary": "在飞书里与智能体私聊，回复实时流式呈现。",
    "channels.brand.feishu.appSecretPlaceholder": "输入飞书应用 App Secret",
    "channels.brand.feishu.ownerClaimGuide":
      "在飞书中找到该机器人并发送以下验证码，确认这是你本人：",

    "channels.brand.wecom.name": "企业微信",
    "channels.brand.wecom.tierLabel": "企业微信机器人",
    "channels.brand.wecom.summary": "在企业微信中与智能体对话，随时同步工作内容。",
    "channels.brand.wecom.botIdPlaceholder": "输入智能机器人 Bot ID",
    "channels.brand.wecom.secretPlaceholder": "输入智能机器人 Secret",
    "channels.brand.wecom.ownerClaimGuide":
      "在企业微信中向该机器人发送以下验证码，确认这是你本人：",

    "channels.brand.dingtalk.name": "钉钉",
    "channels.brand.dingtalk.tierLabel": "钉钉机器人",
    "channels.brand.dingtalk.summary": "在钉钉中直接私聊智能体，支持实时流式回复。",
    "channels.brand.dingtalk.clientSecretPlaceholder": "输入钉钉应用 Client Secret",
    "channels.brand.dingtalk.ownerClaimGuide":
      "在钉钉中向该机器人发送以下验证码，确认这是你本人：",

    "channels.brand.telegram.summary": "通过 Telegram 随时随地与智能体私聊。",
    "channels.brand.telegram.botTokenHint":
      "可在 Telegram @BotFather 通过 /newbot 获取。",
    "channels.brand.telegram.ownerClaimGuide":
      "在 Telegram 中打开你的机器人，发送以下验证码确认身份：",

    "channels.brand.discord.summary": "在 Discord 私信中与智能体对话。",
    "channels.brand.discord.botTokenPlaceholder": "输入 Discord Bot Token",
    "channels.brand.discord.botTokenHint":
      "请确保已在 Developer Portal 启用 Message Content Intent。",
    "channels.brand.discord.ownerClaimGuide":
      "在 Discord 中向你的机器人发送以下验证码确认身份：",

    // Account status labels
    "channels.status.pendingVerification": "待验证",
    "channels.status.online": "已连接",
    "channels.status.connecting": "连接中",
    "channels.status.reconnecting": "重连中",
    "channels.status.authExpired": "登录已过期",
    "channels.status.error": "连接异常",
    "channels.status.paused": "已暂停",
    "channels.status.stopped": "已停止",

    // Delivery error explanations
    "channels.deliveryError.wechatAuthExpired": "微信登录已过期，请重新扫码登录",
    "channels.deliveryError.wechatRejected": "微信接口拒绝了这条消息",
    "channels.deliveryError.wechatConnectFailed": "未连接到微信，请检查网络",
    "channels.deliveryError.wechatAttachmentUploadFailed":
      "附件上传失败，本次回复未发出，请让智能体重新发送",
    "channels.deliveryError.wechatAttachmentUploadNetwork":
      "附件上传时网络异常，本次回复未发出，请稍后让智能体重新发送",
    "channels.deliveryError.wechatAttachmentUnavailable":
      "待发送的附件已不可用，本次回复未发出，请让智能体重新发送",
    "channels.deliveryError.wechatAttachmentRejected":
      "微信拒绝了这个附件，请让智能体重新发送",
    "channels.deliveryError.wechatAttachmentConnectFailed":
      "发送附件时未连接到微信，请检查网络后让智能体重新发送",
    "channels.deliveryError.dispatchDisabled": "发送前通道设置已变化，消息未发送",
    "channels.deliveryError.replyContextUnavailable":
      "请先在微信发一条消息，恢复同步后再试",
    "channels.deliveryError.windowExpired":
      "回复窗口已超过 24 小时，请在对方发送新消息后再试",
    "channels.deliveryError.offline": "通道当前未连接",
    "channels.deliveryError.paused": "通道连接已暂停",
    "channels.deliveryError.authExpired": "登录已过期，请重新扫码登录",
    "channels.deliveryError.rateLimited": "发送过于频繁，请稍后重试",
    "channels.deliveryError.network": "网络连接不稳定，请稍后重试",
    "channels.deliveryError.permissionDenied": "机器人权限不足，请检查配置",
    "channels.deliveryError.payloadTooLarge":
      "回复内容过长，超出该平台单条消息限制",
    "channels.deliveryError.runtimeEventMissing": "原回复内容已不可用",
    "channels.deliveryError.default": "暂时无法同步，请稍后重试",

    // Common channel actions & labels
    "channels.action.connect": "接入通道",
    "channels.action.connectFull": "接入消息通道",
    "channels.action.connectFirst": "接入第一个通道",
    "channels.action.rename": "重命名",
    "channels.action.renameChannel": "重命名通道",
    "channels.action.renameAccount": "重命名 {name}",
    "channels.action.completeVerification": "完成验证",
    "channels.action.viewVerifyGuide": "查看验证指引",
    "channels.action.reloginOrUpdate": "重新登录 / 更新凭据",
    "channels.action.resumeConnection": "恢复连接",
    "channels.action.reconnect": "重新连接",
    "channels.action.pauseConnection": "暂停连接",
    "channels.action.settings": "通道设置",
    "channels.action.unbind": "解除绑定",
    "channels.action.cancelUnbind": "取消解除绑定",
    "channels.action.confirmUnbind": "确认解绑",
    "channels.action.unbinding": "解绑中…",
    "channels.action.cancel": "取消",
    "channels.action.close": "关闭",
    "channels.action.back": "返回",
    "channels.action.backPrev": "返回上一步",
    "channels.action.backToQr": "返回扫码",
    "channels.action.openChat": "打开对话",
    "channels.action.loadingMore": "加载中…",
    "channels.action.loadMore": "加载更多通道",
    "channels.action.copy": "复制",
    "channels.action.copied": "已复制",

    // Shared errors & states
    "channels.error.loadList": "加载消息通道列表失败。",
    "channels.error.loadMore": "加载更多通道失败。",
    "channels.error.readStatus": "读取通道状态失败。",
    "channels.error.rename": "重命名失败。",
    "channels.error.renameChannel": "重命名通道失败。",
    "channels.error.updateStatus": "更新通道状态失败。",
    "channels.error.updateSettings": "更新通道设置失败。",
    "channels.error.unbind": "解除绑定失败。",
    "channels.error.serviceNotEnabled": "消息通道服务尚未启用。",
    "channels.error.resumeSync": "恢复同步失败。",

    // QR code component
    "channels.qr.defaultLabel": "扫码登录二维码",
    "channels.qr.renderFailed": "无法渲染该登录二维码，请刷新二维码重试。",

    // Dialogue sidebar channel list
    "channels.list.regionLabel": "消息通道列表",
    "channels.list.loading": "正在读取消息通道…",
    "channels.list.empty": "暂未接入外部通道",

    // Dialogue topbar channel switcher
    "channels.switcher.mainChat": "主对话",
    "channels.switcher.connectedRegionLabel": "已接入通道",
    "channels.switcher.loading": "正在读取通道…",
    "channels.switcher.triggerLabel": "切换或接入通道",
    "channels.switcher.menuLabel": "对话通道",
    "channels.switcher.copyChatLink": "复制对话链接",

    // Channel thread banner & composer hint
    "channels.banner.moreActionsLabel": "通道更多操作",
    "channels.banner.actionsMenuLabel": "通道操作",
    "channels.banner.syncRepliesTo": "同步回复到{name}",
    "channels.banner.unbindDescription":
      "确定解除「{name}」的绑定吗？历史对话会保留在工作区，但不再收发新消息。",
    "channels.hint.unverified": "尚未完成本人验证",
    "channels.hint.paused": "连接已暂停",
    "channels.hint.authExpired": "登录已过期",
    "channels.hint.connecting": "正在连接{name}…",
    "channels.hint.error": "{name}连接异常",
    "channels.hint.unsynced": "未同步到{name}",
    "channels.hint.tooltipVerify": "点击完成{name}本人验证",
    "channels.hint.tooltipRelogin": "点击重新登录{name}",
    "channels.hint.tooltipResume": "点击恢复{name}连接",
    "channels.hint.tooltipReconnectWithError": "{error}（点击重新连接{name}）",
    "channels.hint.tooltipReconnect": "点击重新连接{name}",
    "channels.hint.tooltipResync": "点击重新开启同步回复到{name}",

    // Settings channels section
    "channels.settings.panelLabel": "消息通道设置面板",
    "channels.settings.title": "消息通道",
    "channels.settings.description":
      "管理已接入的微信、飞书、企业微信、钉钉、Telegram 与 Discord 账号，支持重命名、同步设置与随时打开对话。",
    "channels.settings.loading": "正在加载已接入的消息通道…",
    "channels.settings.empty": "还没有接入任何外部消息通道。",
    "channels.settings.doubleClickRename": "双击可重命名",
    "channels.settings.unverifiedSub":
      "待本人验证（完成前外部消息不会进入对话）",
    "channels.settings.verifiedSub": "已验证本人",
    "channels.settings.syncDesktopReplies": "电脑端回复同步到 {name}",

    // Onboarding dialog
    "channels.onboarding.titleChoose": "接入消息通道",
    "channels.onboarding.titleQr": "扫码接入{name}",
    "channels.onboarding.titleCredentials": "配置{name}凭据",
    "channels.onboarding.titleClaim": "验证{name}本人身份",
    "channels.onboarding.closeAriaLabel": "关闭接入向导",
    "channels.onboarding.chooseDescription":
      "将常用聊天工具接入「对话」。每个通道独立记录消息，同时共享你的全部上下文与记忆。",
    "channels.onboarding.unavailableFallback":
      "当前环境暂未找到可用的通道网关程序，完成配置后即可直接启用。",
    "channels.onboarding.supportedListLabel": "支持的外部消息通道",
    "channels.onboarding.modeQr": "扫码登录",
    "channels.onboarding.modeCredentials": "令牌接入",
    "channels.onboarding.qrGenerating": "正在生成{name}二维码…",
    "channels.onboarding.qrImageLabel": "{name}登录二维码",
    "channels.onboarding.qrExpiredShort": "二维码已失效",
    "channels.onboarding.qrFetching": "正在获取二维码…",
    "channels.onboarding.qrReady": "请使用手机{name}扫描上方二维码",
    "channels.onboarding.qrScanned": "已扫码，请在手机上确认授权",
    "channels.onboarding.qrScannedWithHint":
      "已扫码，请在手机上确认授权（{hint}）",
    "channels.onboarding.qrVerifyRetry":
      "验证码校验未通过，请重新输入手机上显示的 6 位数字验证码",
    "channels.onboarding.qrVerifyPrompt":
      "微信安全验证：请输入手机确认页显示的验证码",
    "channels.onboarding.qrExpired": "二维码已过期，请刷新重试",
    "channels.onboarding.qrFailed": "登录失败，请刷新二维码重试",
    "channels.onboarding.openAuthPage": "在浏览器中打开授权页",
    "channels.onboarding.wechatProtocolNote":
      "Morphz 使用 OpenClaw 协议本地直连微信，扫码后手机端确认页会显示「OpenClaw」名称，这是正常现象，点击确认即可。你的聊天内容仅保存在本地工作区。",
    "channels.onboarding.verifyCodeLabel": "手机确认验证码",
    "channels.onboarding.verifyCodePlaceholder": "输入数字验证码",
    "channels.onboarding.verifySubmitting": "提交中…",
    "channels.onboarding.verifySubmit": "确认提交",
    "channels.onboarding.refreshQr": "刷新二维码",
    "channels.onboarding.switchToManualCredentials":
      "改用自有开发者凭据手动接入",
    "channels.onboarding.hideField": "隐藏 {label}",
    "channels.onboarding.showField": "显示 {label}",
    "channels.onboarding.claimDescriptionPrefix": "账号",
    "channels.onboarding.claimDescriptionSuffix":
      "已连接。在完成本人验证前，来自陌生人的消息不会进入你的对话或记忆。",
    "channels.onboarding.claimCodeExpired": "已失效（请重新生成）",
    "channels.onboarding.refreshClaimCode": "刷新验证码",
    "channels.onboarding.claimWaitingPrefix":
      "正在等待你发送验证码（支持直接发送 6 位数字或",
    "channels.onboarding.claimWaitingCode": "/bind 验证码",
    "channels.onboarding.claimWaitingSuffix": "）…",
    "channels.onboarding.manualClaimToggle": "已知本人 Peer ID / OpenID？手动绑定",
    "channels.onboarding.manualPeerIdLabel":
      "本人平台 Peer ID（如 open_id / user_id）",
    "channels.onboarding.manualPeerIdPlaceholder": "例如 ou_xxx 或 123456789",
    "channels.onboarding.binding": "绑定中…",
    "channels.onboarding.confirmBind": "确认绑定",
    "channels.onboarding.verifyingAndConnecting": "验证并连接中…",
    "channels.onboarding.verifyAndConnect": "验证并接入",
    "channels.onboarding.verifyLaterAndClose": "稍后验证并关闭",
    "channels.onboarding.errorAccountMissing":
      "账号已完成登录，但暂未读取到账号记录，请稍后刷新查看。",
    "channels.onboarding.errorGetDetails": "获取已接入通道详情失败。",
    "channels.onboarding.errorGenerateQr": "生成登录二维码失败，请重试。",
    "channels.onboarding.errorStartQr": "启动扫码登录失败。",
    "channels.onboarding.errorVerifyCredentials": "凭据校验失败，请检查后重试。",
    "channels.onboarding.errorLoginExpired": "登录已失效，请刷新二维码重试。",
    "channels.onboarding.errorVerifyCodeRequired": "请输入手机上显示的验证码。",
    "channels.onboarding.errorSubmitVerifyCode": "提交验证码失败，请重试。",
    "channels.onboarding.errorFieldRequired": "请填写 {label}。",
    "channels.onboarding.errorConnectCredentials":
      "接入凭据校验失败，请检查后重试。",
    "channels.onboarding.errorRefreshClaimCode": "刷新绑定码失败。",
    "channels.onboarding.errorPeerIdRequired": "请输入本人账号的 Peer ID。",
    "channels.onboarding.errorManualClaim": "手动绑定失败，请核对修订或重试。",
    "channels.onboarding.errorCopyCode": "复制失败，请手动选中验证码复制。",
  } as const;
