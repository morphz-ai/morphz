import { defineMessages } from "../types.js";

export const shellMessages = defineMessages({
  zh: {
    // View / navigation labels (App.tsx)
    "shell.view.dialogue": "对话",
    "shell.view.inbox": "事项",
    "shell.view.content": "资料",
    "shell.view.desk": "应用管理",
    "shell.view.projects": "项目",

    // App startup & connection (App.tsx)
    "shell.startup.opening": "正在打开 Morphz…",
    "shell.startup.syncingWorkspace": "正在同步工作空间…",
    "shell.startup.wakingCloud": "正在唤醒云端，请稍候…",
    "shell.startup.cloudWakeTimeout": "云端唤醒超时，请点击重试。",
    "shell.startup.openingWorkspace": "正在打开工作空间…",
    "shell.startup.workspaceLoadError": "暂时无法打开工作空间，请重试。",
    "shell.startup.retry": "重试",
    "shell.startup.reconnect": "重新连接",
    "shell.startup.reloginFailed": "重新登录失败。",
    "shell.startup.reloginCloud": "重新登录云端",
    "shell.startup.switchLocalFailed": "切回本地失败。",
    "shell.startup.switchLocal": "切回本地",
    "shell.startup.githubLoginBrowser": "请在浏览器完成 GitHub 登录",
    "shell.startup.githubLoginBrowserCode":
      "请在浏览器完成 GitHub 登录（确认码：{code}）",
    "shell.startup.cancelLogin": "取消登录",
    "shell.startup.inviteActivateFailed": "邀请码激活失败。",
    "shell.startup.inviteCodeLabel": "内测邀请码",
    "shell.startup.enableCloud": "启用云端",

    // Login & session expired (App.tsx)
    "shell.auth.sessionExpired": "登录状态已过期",
    "shell.auth.githubAuthPending":
      "请在打开的浏览器窗口中完成 GitHub 授权…",
    "shell.auth.githubAuthPendingCode":
      "请在打开的浏览器窗口中完成 GitHub 授权（验证码 {code}）…",
    "shell.auth.cloudExpiredDesc": "请登录云端账号以继续使用，或先切回本地。",
    "shell.auth.startCloudLoginFailed": "发起云端登录失败。",
    "shell.auth.loginCloudAccount": "登录云端账号",
    "shell.auth.notRestored": "尚未恢复登录，请先完成登录。",
    "shell.auth.refreshing": "刷新中…",
    "shell.auth.refreshConnection": "刷新连接",
    "shell.auth.expiredDesc": "请登录以继续使用，未发送的草稿已保留在本地。",
    "shell.auth.goToLogin": "前往登录",
    "shell.auth.loginTitle": "登录 Morphz",
    "shell.auth.loginFailed": "登录失败，请重试。",
    "shell.auth.credentialLabel": "登录凭据",
    "shell.auth.credentialHint": "使用管理员提供的登录凭据，不是模型 API Key。",
    "shell.auth.loggingIn": "登录中…",
    "shell.auth.login": "登录",
    "shell.auth.logoutFailed": "退出登录失败，请稍后重试。",

    // Sidebar mode & navigation (App.tsx)
    "shell.sidebar.modeMenu": "侧栏显示模式",
    "shell.sidebar.modeExpanded": "展开侧栏",
    "shell.sidebar.modeCompact": "仅显示图标",
    "shell.sidebar.modeHidden": "隐藏侧栏",
    "shell.sidebar.navLabel": "工作空间导航",
    "shell.sidebar.closeNavMenu": "关闭导航菜单",
    "shell.sidebar.archivedOrDeleted": "已归档 / 已删除",
    "shell.sidebar.releaseToPin": "松开固定到左侧栏",
    "shell.sidebar.dragToPin": "拖至此处固定到左侧栏",
    "shell.sidebar.hideHint": "隐藏侧边栏（右键切换显示模式）",
    "shell.sidebar.showHint": "显示侧边栏（右键切换显示模式）",
    "shell.sidebar.returnToDialogue": "返回对话",
    "shell.sidebar.home": "返回官网",
    "shell.sidebar.search": "搜索资料",
    "shell.sidebar.searchTitle": "搜索资料 ({shortcut})",
    "shell.sidebar.mainRegion": "主工作区",
    "shell.sidebar.openingItem": "正在打开「{title}」…",
    "shell.sidebar.openingFallbackTitle": "内容",
    "shell.sidebar.dismissHint": "收起提示",
    "shell.sidebar.openInLauncher": "请在应用启动台打开「{title}」。",

    // Workspace notices & errors (App.tsx)
    "shell.notice.inputScopeChanged": "输入工作范围已有变化，原草稿已保留。",
    "shell.notice.invalidAppTarget": "应用目标无效，原草稿已保留。",
    "shell.notice.createOrScopeUnavailable":
      "新建能力或输入工作范围当前不可用，原草稿已保留。",
    "shell.notice.appOrConnectionUnavailable":
      "应用或数据连接当前不可用，原草稿已保留。",
    "shell.notice.inputScopeUnavailable": "输入工作范围当前不可用，原草稿已保留。",
    "shell.notice.appViewOpenFailed":
      "应用界面暂时无法打开，原资料与草稿仍保留。",
    "shell.notice.invalidOriginalRef": "原件引用无效，当前位置未改变。",
    "shell.notice.originalReadAborted": "原件读取已取消或超时，当前位置未改变。",
    "shell.notice.originalReadFailed": "原件暂时无法读取。",
    "shell.notice.importedImage": "导入的图片",
    "shell.notice.importFailed": "导入失败。",
    "shell.notice.stagedDraftChanged": "该暂存草稿已发布或已丢弃。",
    "shell.notice.collabAppOpenFailed": "协作应用暂时无法打开。",
    "shell.notice.messageNotFound": "找不到原消息，或当前账号无权查看。",
    "shell.notice.collaboratorChatUnavailable": "该协作者对话不可用。",
    "shell.notice.resourceUnavailable": "资源不存在或无权访问。",
    "shell.notice.codeAppOpenFailed": "Code 应用暂时无法打开。",
    "shell.notice.terminalAppOpenFailed": "终端应用暂时无法打开。",
    "shell.notice.resendFailed": "重推消息失败。",
    "shell.notice.enableAppFirst": "请先在应用管理中启用或连接该应用。",
    "shell.notice.appOpenFailed": "应用暂时无法打开。",
    "shell.notice.appUninstalled": "已卸载「{title}」",
    "shell.notice.appReinstalled": "已重新安装「{title}」",
    "shell.notice.appCloseFailed": "关闭应用失败。",
    "shell.notice.waitSubmission": "消息正在提交，请等待结果后整理草稿。",
    "shell.notice.messageLocateFailed":
      "原消息暂时无法定位，当前内容与草稿已保留。",
    "shell.notice.sendFailed": "发送失败。",
    "shell.notice.originalMessageUnavailable": "原消息不可用，未重新发送。",
    "shell.notice.undoArchiveFailed": "撤销归档失败。",

    // Scope, labels, inspector & connection (App.tsx)
    "shell.scope.draftPrefix": "草稿 · {title}",
    "shell.scope.draftNewDoc": "草稿 · 新建文档",
    "shell.scope.newDocDraft": "新建文档草稿",
    "shell.scope.browser": "浏览器",
    "shell.scope.original": "原件",
    "shell.scope.appView": "应用界面",
    "shell.scope.noProject": "无项目",
    "shell.scope.appTarget": "应用目标",
    "shell.scope.collaborator": "协作者",
    "shell.scope.collaboratorRole": "协作者 · {role}",
    "shell.scope.application": "应用：{title} · {id}@{version}",
    "shell.scope.existingSourceBlocked":
      "原输入中已有来源或专用请求，请先处理原请求；原草稿已保留。",
    "shell.inspector.executions": "执行记录",
    "shell.inspector.agentSettings": "{agent} 设定",
    "shell.inspector.annotations": "批注",
    "shell.inspector.hideTitle": "隐藏右侧栏 · {title}",
    "shell.inspector.showTitle": "显示右侧栏 · {title}",
    "shell.connection.appOffline": "应用连接中断",
    "shell.connection.agentConnected": "智能体已连接",
    "shell.connection.agentError": "智能体连接异常",
    "shell.connection.agentDisconnected": "智能体未连接",
    "shell.connection.agentErrorSaved": "智能体连接异常 · 消息已保留",
    "shell.connection.agentConnecting": "正在连接智能体",
    "shell.connection.agentNotConnectedSaved": "尚未连接智能体 · 输入只会保存",
    "shell.connection.details": "连接详情",
    "shell.cloud.account": "云端账号",
    "shell.cloud.login": "登录",
    "shell.cloud.executionNode": "执行节点",
    "shell.cloud.badgeCloud": "云端",
    "shell.cloud.badgeLocal": "本机",

    // Retired project & conversation (App.tsx)
    "shell.project.deletedTitle": "已删除项目",
    "shell.project.archivedTitle": "已归档项目",
    "shell.project.retiredDesc": "会话、内容和事项仍保留。恢复项目后可以继续工作。",
    "shell.project.restore": "恢复项目",
    "shell.project.backToList": "返回项目列表",
    "shell.project.deletedBanner": "项目已删除，原数据与草稿仍保留。",
    "shell.project.archivedBanner": "项目已归档，原数据与草稿仍保留。",
    "shell.conversation.currentLabel": "当前对话",
    "shell.conversation.loading": "正在读取对话…",
    "shell.conversation.archivedBanner": "对话已归档，历史和后台工作仍保留。",
    "shell.conversation.restore": "恢复对话",

    // Composer (App.tsx)
    "shell.composer.ariaLabel": "AI 输入",
    "shell.composer.inputAriaLabel": "AI 输入内容",
    "shell.composer.offlineDisabled": "离线暂不可发送",
    "shell.composer.sending": "正在发送…",
    "shell.composer.uploading": "正在添加附件…",
    "shell.composer.appViewBlocked": "当前应用界面暂不可发送",
    "shell.composer.referencedLibrary": "已引用资料",
    "shell.composer.openDraft": "打开暂存草稿：{title}",
    "shell.composer.openLibrary": "打开资料：{title}",
    "shell.composer.removeRef": "移除引用：{title}",
    "shell.composer.supplementTarget": "补充目标",
    "shell.composer.originalWorkUnavailable": "原工作已不可用",
    "shell.composer.cancelSupplement": "取消补充，改为普通输入",
    "shell.composer.removeRefSimple": "移除引用",
    "shell.composer.attachReadingPosition": "附带当前阅读位置",
    "shell.composer.saveAsAnnotation": "保存为批注",
    "shell.composer.switchToQuestion": "改为提问",
    "shell.composer.noDefaultModel": "尚未配置默认模型，配置后即可开始对话。",
    "shell.composer.configureModel": "配置模型",
    "shell.composer.dismissNoModel": "关闭模型配置提示",
    "shell.composer.placeholderSupplement": "补充这项工作的要求…",
    "shell.composer.placeholderAnnotation": "写下批注…",
    "shell.composer.placeholderTaskResult":
      "写下结果；提交后将以你的身份完成这件事项…",
    "shell.composer.placeholderDefault": "提出想法，或让工作继续…",
    "shell.composer.workEndedNote": "原工作已结束，补充未送达。 ",
    "shell.composer.sendAsPlainMessage": "改为普通消息发送",
    "shell.composer.verifyingDelivery":
      "正在核对原投递；确认前保留这份草稿，请勿另发一遍。",
    "shell.composer.submitTaskResultBy": "{actor} · 提交事项结果",
    "shell.composer.scopeSupplement": "补充原工作",
    "shell.composer.scopeTaskResult": "提交事项结果",
    "shell.composer.cancelTaskResult": "取消提交事项结果",
    "shell.composer.cancelIntent": "取消{intent}",
    "shell.composer.cancelScriptRef": "取消剧本请求引用",
    "shell.composer.removeInputAssociation": "移除本次输入关联",
    "shell.composer.cognitiveAppHeading": "本次输入使用的应用",
    "shell.composer.dataConnection": "数据连接",
    "shell.composer.cognitiveAppUnavailable":
      "应用或数据连接当前不可用，目标和原草稿仍保留。",
    "shell.composer.changeInputApp": "更改本次输入应用",
    "shell.composer.selectInputApp": "选择本次输入应用",
    "shell.composer.removeInputApp": "移除本次输入应用",
    "shell.composer.scriptRequestPrefix": "剧本请求 · ",
    "shell.composer.removeScriptRef": "移除剧本请求引用",
    "shell.composer.submitResultComplete": "提交结果并完成事项",
    "shell.composer.submitResultCompleteRev": "提交结果并完成 · v{revision}",
    "shell.composer.changeToPlainInput": "改为普通输入",
    "shell.composer.changeToPlainInputHint": "改为普通输入，不完成事项",
    "shell.composer.removeIntent": "移除输入意图",
    "shell.composer.intentDisabledReason":
      "当前输入已关联专用工作或暂不可用，请先处理原草稿。",
    "shell.composer.screenshotTitle": "截图输入（按住 {key} 点击隐藏 Morphz）",
    "shell.composer.voiceInput": "语音输入",
    "shell.composer.stopDictation": "停止听写",
    "shell.composer.startDictation": "开始听写",

    // CognitiveOriginalView.tsx
    "shell.original.version": "版本：{version}",
    "shell.original.retryRead": "重试读取原件",
    "shell.original.reread": "重新读取原件",
    "shell.original.retry": "重试",
    "shell.original.rereadShort": "重新读取",
    "shell.original.ariaLabel": "原件",
    "shell.original.loading": "正在读取原件…",

    // DesktopCloudMenu.tsx
    "shell.desktopCloud.mainProcessOutdated":
      "桌面端主进程尚未更新，请完全退出 Morphz（⌘Q）并重新打开后再试。",
    "shell.desktopCloud.copyUrlFailed":
      "无法复制授权链接，请使用「重新打开浏览器」。",
    "shell.desktopCloud.switchCloudFailed": "切换到云端失败。",
    "shell.desktopCloud.logoutFailed": "退出账号失败。",
    "shell.desktopCloud.loggingInEllipsis": "正在登录云端…",
    "shell.desktopCloud.accountPendingInvite": "云端账号待激活",
    "shell.desktopCloud.currentAccount": "当前：@{login}",
    "shell.desktopCloud.currentCloud": "当前：云端",
    "shell.desktopCloud.currentLocal": "当前：本地",
    "shell.desktopCloud.brand": "Morphz 云端",
    "shell.desktopCloud.menuLabel": "云端菜单",
    "shell.desktopCloud.addingAccount": "正在添加账号",
    "shell.desktopCloud.loggingIn": "正在登录云端",
    "shell.desktopCloud.addingAccountDesc":
      "请在打开的浏览器窗口中选择或登录要添加的 GitHub 账号。",
    "shell.desktopCloud.loggingInDesc": "请在打开的浏览器窗口中完成 GitHub 授权。",
    "shell.desktopCloud.userCodePrefix": "确认码：",
    "shell.desktopCloud.openExternalUnsupported": "当前环境不支持打开外部浏览器。",
    "shell.desktopCloud.openUrlFailed": "无法打开授权链接。",
    "shell.desktopCloud.reopenBrowser": "重新打开浏览器",
    "shell.desktopCloud.copied": "已复制",
    "shell.desktopCloud.copy": "复制",
    "shell.desktopCloud.cancelLoginFailed": "取消登录失败。",
    "shell.desktopCloud.cancel": "取消",
    "shell.desktopCloud.introDesc":
      "登录云端后，可在网页和手机随时接续对话。本地数据始终保留。",
    "shell.desktopCloud.startLoginFailed": "未能发起云端登录。",
    "shell.desktopCloud.loginWithGithub": "使用 GitHub 登录",
    "shell.desktopCloud.hideEntry": "在顶栏隐藏此入口",
    "shell.desktopCloud.pendingInvite": "待激活",
    "shell.desktopCloud.inviteRequiredDesc": "当前账号需填写邀请码后才能使用云端。",
    "shell.desktopCloud.goEnterInvite": "前往填写邀请码",
    "shell.desktopCloud.addAccount": "添加账号",
    "shell.desktopCloud.workspacesAndAccounts": "工作空间与账号",
    "shell.desktopCloud.pendingInviteRow": "待激活 · 前往填写邀请码",
    "shell.desktopCloud.cloudSyncRow": "云端 · 多端同步",
    "shell.desktopCloud.confirmLogoutAria": "确认退出 @{login}",
    "shell.desktopCloud.confirmLogout": "确认退出",
    "shell.desktopCloud.logoutAria": "退出 @{login}",
    "shell.desktopCloud.switchLocalFailed": "切换到本地失败。",
    "shell.desktopCloud.local": "本地",
    "shell.desktopCloud.localOnly": "仅存本机",
    "shell.desktopCloud.cloudAgentsCount": "云端 Agent（{count}）",
    "shell.desktopCloud.switchCloudAgent": "切换云端 Agent",
    "shell.desktopCloud.switchCloudAgentFailed": "切换云端 Agent 失败。",
    "shell.desktopCloud.sourceLocalImported": "本机迁入",
    "shell.desktopCloud.sourceCloud": "云端",
    "shell.desktopCloud.defaultSuffix": " · 默认",
    "shell.desktopCloud.uploadLocalAgent": "上传本机 Agent 到云端",

    // Notifications.tsx
    "shell.notifications.modeAll": "全部接收",
    "shell.notifications.modeOff": "静音关闭",
    "shell.notifications.settingsLoadFailed": "暂时无法读取通知设置，请重试。",
    "shell.notifications.settingsChanged": "通知设置已变化，请重新选择。",
    "shell.notifications.settingsSaveUnconfirmed": "通知设置未确认保存，请重试。",
    "shell.notifications.prefsAria": "通知偏好",
    "shell.notifications.title": "通知",
    "shell.notifications.retry": "重试",
    "shell.notifications.loadingSettings": "正在读取通知设置…",
    "shell.notifications.scopeLegend": "通知提醒",
    "shell.notifications.scopeHint": "开启后接收事项进展、协作提醒与系统通知；关闭后不再显示未读角标。",
    "shell.notifications.readUnconfirmed": "通知已打开，已读状态尚未确认。",
    "shell.notifications.syncFailed": "暂时无法同步通知。",
    "shell.notifications.triggerUnread": "通知，{count} 项未读",
    "shell.notifications.markAllRead": "全部标为已读",
    "shell.notifications.settingsAria": "通知设置",
    "shell.notifications.closeAria": "关闭通知",
    "shell.notifications.retrySync": "重试同步",
    "shell.notifications.itemUnreadAria": "未读，{title}，{reason}",
    "shell.notifications.itemReadAria": "{title}，{reason}",
    "shell.notifications.permissionDenied": "请重新登录或检查事项权限。",
    "shell.notifications.permissionVerifyFailed": "暂时无法确认事项权限，请重试。",
    "shell.notifications.loading": "正在加载通知…",
    "shell.notifications.empty": "暂无通知",

    // OnboardingExperience.tsx
    "shell.onboarding.tourCloudTitle": "云端与本地",
    "shell.onboarding.tourCloudDesc":
      "登录云端即可多端同步，也支持添加多个账号，或随时切回本地使用。",
    "shell.onboarding.tourAppearanceTitle": "外观与背景",
    "shell.onboarding.tourAppearanceDesc":
      "自由切换亮色、暗色与主题色，也可以在「光影」「蝴蝶」「纯色」背景间随时切换。",
    "shell.onboarding.tourNavTitle": "对话、事项与项目",
    "shell.onboarding.tourNavDesc":
      "在对话、事项、资料和项目之间一键切换，聊天、文档和待办都集中在这里。",
    "shell.onboarding.tourComposerTitle": "随时开始对话",
    "shell.onboarding.tourComposerDesc":
      "直接打字、发图片、传文件或语音输入，也可以在这里切换模型，随时提出想法。",
    "shell.onboarding.tourAppsTitle": "常用应用随时打开",
    "shell.onboarding.tourAppsDesc":
      "写作、阅读、浏览器和剧本工作室等工具都在这里，打开就能用，内容也能直接带进对话。",
    "shell.onboarding.switchLocalFailed": "切换到本地失败，请重试。",
    "shell.onboarding.startCloudLoginFailed": "发起云端登录失败，请稍后重试。",
    "shell.onboarding.inviteFailed": "邀请码验证失败，请检查后重试。",
    "shell.onboarding.firstLaunchRegion": "首次使用选择",
    "shell.onboarding.subtitle": "蜕变 · 自演进智能体",
    "shell.onboarding.signedInNeedInvite":
      "已登录 @{login}，输入邀请码即可启用云端",
    "shell.onboarding.inviteCodeAria": "内测邀请码",
    "shell.onboarding.inviteCodePlaceholder": "输入邀请码",
    "shell.onboarding.enableCloud": "启用云端",
    "shell.onboarding.useLocalFirst": "先在本地使用",
    "shell.onboarding.browserAuth": "请在浏览器完成 GitHub 授权",
    "shell.onboarding.browserAuthCode":
      "请在浏览器完成 GitHub 授权（确认码：{code}）",
    "shell.onboarding.reopenBrowser": "重新打开浏览器",
    "shell.onboarding.cancelLogin": "取消登录",
    "shell.onboarding.loginCloud": "登录云端账号",
    "shell.onboarding.back": "返回",
    "shell.onboarding.footnote": "本地数据仅保存在当前电脑，之后也可随时登录云端。",
    "shell.onboarding.tourDialogAria": "Morphz 功能引导",
    "shell.onboarding.tourSkipAria": "跳过功能引导",
    "shell.onboarding.tourSkip": "跳过引导",
    "shell.onboarding.tourPrev": "上一步",
    "shell.onboarding.tourFinish": "开始使用",
    "shell.onboarding.tourNext": "下一步",

    // PinnedSidebarNav.tsx
    "shell.pinnedNav.removeSidebar": "从左侧栏移除",
    "shell.pinnedNav.removedAnnouncement": "已从左侧栏移除快捷入口；应用仍保留",
    "shell.pinnedNav.unpinDock": "从 Dock 移除",
    "shell.pinnedNav.pinDock": "固定到 Dock",
    "shell.pinnedNav.moveUp": "上移",
    "shell.pinnedNav.moveDown": "下移",
    "shell.pinnedNav.reorderedAnnouncement": "已更新左侧栏顺序",
    "shell.pinnedNav.closeApp": "关闭应用",
    "shell.pinnedNav.menuLabel": "{title}左侧栏菜单",
    "shell.pinnedNav.pinSidebar": "固定到左侧栏",
    "shell.pinnedNav.pinnedAnnouncement": "已将{title}固定到左侧栏",
    "shell.pinnedNav.pinnedGenericAnnouncement": "已固定到左侧栏",
    "shell.pinnedNav.runningMenuLabel": "{title}运行中菜单",
    "shell.pinnedNav.releaseRemoveCompact": "松开移除",
    "shell.pinnedNav.releaseRemoveFull": "松开移除快捷入口（保留应用）",
    "shell.pinnedNav.releasePinCompact": "松开固定",
    "shell.pinnedNav.releasePinFull": "松开固定到左侧栏",
    "shell.pinnedNav.dragUpPinCompact": "上拖固定",
    "shell.pinnedNav.dragUpPinFull": "拖到上方即可固定",
    "shell.pinnedNav.mainNavAria": "主导航",
    "shell.pinnedNav.experimentalBadge": "实验版",
    "shell.pinnedNav.collapse": "收起{title}",
    "shell.pinnedNav.expand": "展开{title}",
    "shell.pinnedNav.runningAppsAria": "运行中的应用",
    "shell.pinnedNav.runningTitleHint": "{title} · 运行中（可拖拽固定到上方）",
    "shell.pinnedNav.closeAppAria": "关闭应用 {title}",
    "shell.pinnedNav.closeAppTitle": "关闭 {title}",

    // ProductBridge.tsx
    "shell.productBridge.ariaLabel": "Morphz 产品入口",
    "shell.productBridge.currentMyAgent": "当前：我的 Agent",
    "shell.productBridge.productAndOss": "产品与开源",
    "shell.productBridge.productHomePending": "产品主页上线后开放入口",
    "shell.productBridge.officialMorphz": "认识官方 Morphz",
    "shell.productBridge.isolationNote":
      "你的工作空间与官方 Morphz 的共享认知彼此独立。",

    // ProfileMenu.tsx
    "shell.profile.profile": "个人资料",
    "shell.profile.searchLibrary": "搜索资料",
    "shell.profile.searchShort": "搜索",
    "shell.profile.appearance": "外观设置",
    "shell.profile.appearanceShort": "外观",
    "shell.profile.notifications": "通知",
    "shell.profile.notificationsUnread": "通知，{count} 项未读",
    "shell.profile.cloudAccount": "云端账号",
    "shell.profile.settings": "设置",
    "shell.profile.returnHome": "返回官网",
    "shell.profile.homeShort": "官网",
    "shell.profile.logout": "退出当前身份",
    "shell.profile.logoutShort": "退出登录",
    "shell.profile.menuLabel": "用户菜单",
    "shell.profile.menuDescription": "{name} · {status}",
    "shell.profile.menuDescriptionUnread":
      "{name} · {status} · {count} 项未读通知",

    // UnderstandingPanel.tsx
    "shell.understanding.updatedAt": "更新于 {time} · v{revision}",
    "shell.understanding.sourcesSummary": "参考内容 · {count}",
    "shell.understanding.contentUnavailable": "内容已不可用",
    "shell.understanding.versionUnavailable": "此类内容暂不能从这里打开指定版本",
    "shell.understanding.loading": "正在读取项目理解…",
    "shell.understanding.loadFailed": "暂时无法读取当前理解。",
    "shell.understanding.retry": "重试",
    "shell.understanding.empty": "暂无项目理解，可在对话中让智能体帮你梳理沉淀。",
    "shell.understanding.composeCorrect":
      "请更新当前工作空间的公开理解。需要纠正或补充的内容：",
    "shell.understanding.correctBtn": "纠正或补充",
    "shell.understanding.composeUpdate":
      "请根据最新进展更新当前工作空间的公开理解。",
    "shell.understanding.composeCreate":
      "请梳理当前工作空间的公开理解，包括目标、约束和已确认的事实。",
    "shell.understanding.updateBtn": "更新理解",
    "shell.understanding.createBtn": "梳理理解",
    "shell.understanding.panelTitle": "当前理解",
    "shell.understanding.resizeLabel": "调整当前理解宽度",

    // UserInputDialog.tsx
    "shell.userInput.sending": "发送中",
    "shell.userInput.recheck": "核对投递",
    "shell.userInput.send": "发送",
    "shell.userInput.ariaLabel": "补充问题",
    "shell.userInput.closeLater": "关闭，稍后回复",
    "shell.userInput.inputLabelWithOptions": "补充说明，或直接填写答案",
    "shell.userInput.inputLabelPlain": "你的回复",
    "shell.userInput.clearSelection": "取消选择",
    "shell.userInput.placeholderWithOptions": "补充回答…",
    "shell.userInput.placeholderPlain": "输入回答…",
    "shell.userInput.noLongerPending":
      "问题已不再待答，或当前状态尚未确认。输入已保留。",
    "shell.userInput.tooLong": "回复过长，请缩短后发送。",

    // UserInputDialogHost.tsx
    "shell.userInputHost.permissionDenied":
      "当前无权回复此任务，草稿已保留。恢复访问权限后，请关闭并重新打开核对。 {detail}",
    "shell.userInputHost.identityChanged":
      "问题的执行身份已变化，未切换到其他问题。",
    "shell.userInputHost.readFailed": "暂时无法读取这个问题，请关闭后重试。",
    "shell.userInputHost.deliveryUnconfirmed": "投递结果尚未确认。",
    "shell.userInputHost.answerSaved": "{message} 答案已保留。",
    "shell.userInputHost.answerAndDeliverySaved":
      "{message} 答案和本次投递已保留，核对不会另发一条回复。",
    "shell.userInputHost.originalWork": "原工作",
    "shell.userInputHost.reading": "正在读取问题…",
    "shell.userInputHost.replyNotAllowed":
      "当前工作不可回复，恢复任务并刷新后再试。",
    "shell.userInputHost.paused": "任务已暂停，恢复任务后可以回复。",

    // WebCloudAgentMenu.tsx
    "shell.webCloud.sourceLocalImported": "本机迁入",
    "shell.webCloud.sourceCloud": "云端",
    "shell.webCloud.statusRunning": "在线",
    "shell.webCloud.statusSleeping": "休眠",
    "shell.webCloud.statusError": "异常",
    "shell.webCloud.statusReady": "就绪",
    "shell.webCloud.fetchFailed": "未能获取智能体列表。",
    "shell.webCloud.triggerTitle": "当前云端 Agent：{label}",
    "shell.webCloud.menuLabel": "切换云端 Agent",
    "shell.webCloud.heading": "我的云端 Agents",
    "shell.webCloud.selectAgentAria": "选择云端 Agent",
    "shell.webCloud.openNewTabAria": "在新标签页打开 {name}",
    "shell.webCloud.openNewTabTitle": "在新标签页打开",
    "shell.webCloud.manageAgents": "管理云端 Agents",

    // shell/WorkspaceTopbar.tsx
    "shell.topbar.ariaLabel": "{label}工具栏",
    "shell.topbar.hideSidebarHint": "隐藏侧边栏（右键切换显示模式）",
    "shell.topbar.showSidebarHint": "显示侧边栏（右键切换显示模式）",
    "shell.topbar.closeNavMenu": "关闭导航菜单",
    "shell.topbar.openNavMenu": "打开导航菜单",
    "shell.topbar.historyGroup": "浏览位置",
    "shell.topbar.backAria": "返回上一位置",
    "shell.topbar.backTitle": "后退 · ⌘[ / Alt+←",
    "shell.topbar.forwardAria": "前往下一位置",
    "shell.topbar.forwardTitle": "前进 · ⌘] / Alt+→",
    "shell.topbar.newDocument": "新建文档",
    "shell.topbar.loadingContent": "正在加载内容",
  },
  en: {
    // View / navigation labels (App.tsx)
    "shell.view.dialogue": "Chat",
    "shell.view.inbox": "Tasks",
    "shell.view.content": "Library",
    "shell.view.desk": "Apps",
    "shell.view.projects": "Projects",

    // App startup & connection (App.tsx)
    "shell.startup.opening": "Opening Morphz…",
    "shell.startup.syncingWorkspace": "Syncing workspace…",
    "shell.startup.wakingCloud": "Waking up Cloud, please wait…",
    "shell.startup.cloudWakeTimeout": "Cloud wake-up timed out. Please retry.",
    "shell.startup.openingWorkspace": "Opening workspace…",
    "shell.startup.workspaceLoadError":
      "Unable to open workspace right now. Please retry.",
    "shell.startup.retry": "Retry",
    "shell.startup.reconnect": "Reconnect",
    "shell.startup.reloginFailed": "Failed to sign in again.",
    "shell.startup.reloginCloud": "Sign in to Cloud again",
    "shell.startup.switchLocalFailed": "Failed to switch back to local.",
    "shell.startup.switchLocal": "Switch to local",
    "shell.startup.githubLoginBrowser":
      "Complete GitHub sign-in in your browser",
    "shell.startup.githubLoginBrowserCode":
      "Complete GitHub sign-in in your browser (code: {code})",
    "shell.startup.cancelLogin": "Cancel sign-in",
    "shell.startup.inviteActivateFailed": "Failed to activate invite code.",
    "shell.startup.inviteCodeLabel": "Beta invite code",
    "shell.startup.enableCloud": "Enable Cloud",

    // Login & session expired (App.tsx)
    "shell.auth.sessionExpired": "Session expired",
    "shell.auth.githubAuthPending":
      "Complete GitHub authorization in the open browser window…",
    "shell.auth.githubAuthPendingCode":
      "Complete GitHub authorization in the open browser window (code {code})…",
    "shell.auth.cloudExpiredDesc":
      "Sign in to your Cloud account to continue, or switch back to local.",
    "shell.auth.startCloudLoginFailed": "Failed to start Cloud sign-in.",
    "shell.auth.loginCloudAccount": "Sign in to Cloud",
    "shell.auth.notRestored":
      "Sign-in has not been restored yet. Please sign in first.",
    "shell.auth.refreshing": "Refreshing…",
    "shell.auth.refreshConnection": "Refresh connection",
    "shell.auth.expiredDesc":
      "Sign in to continue. Unsent drafts remain saved locally.",
    "shell.auth.goToLogin": "Sign in",
    "shell.auth.loginTitle": "Sign in to Morphz",
    "shell.auth.loginFailed": "Sign-in failed. Please try again.",
    "shell.auth.credentialLabel": "Access token",
    "shell.auth.credentialHint":
      "Use the sign-in token provided by your admin, not a model API key.",
    "shell.auth.loggingIn": "Signing in…",
    "shell.auth.login": "Sign in",
    "shell.auth.logoutFailed": "Failed to sign out. Please try again later.",

    // Sidebar mode & navigation (App.tsx)
    "shell.sidebar.modeMenu": "Sidebar display mode",
    "shell.sidebar.modeExpanded": "Expanded sidebar",
    "shell.sidebar.modeCompact": "Icons only",
    "shell.sidebar.modeHidden": "Hide sidebar",
    "shell.sidebar.navLabel": "Workspace navigation",
    "shell.sidebar.closeNavMenu": "Close navigation menu",
    "shell.sidebar.archivedOrDeleted": "Archived / Deleted",
    "shell.sidebar.releaseToPin": "Release to pin to sidebar",
    "shell.sidebar.dragToPin": "Drag here to pin to sidebar",
    "shell.sidebar.hideHint": "Hide sidebar (right-click for display mode)",
    "shell.sidebar.showHint": "Show sidebar (right-click for display mode)",
    "shell.sidebar.returnToDialogue": "Back to Chat",
    "shell.sidebar.home": "Visit website",
    "shell.sidebar.search": "Search Library",
    "shell.sidebar.searchTitle": "Search Library ({shortcut})",
    "shell.sidebar.mainRegion": "Main workspace",
    "shell.sidebar.openingItem": "Opening “{title}”…",
    "shell.sidebar.openingFallbackTitle": "item",
    "shell.sidebar.dismissHint": "Dismiss hint",
    "shell.sidebar.openInLauncher": "Open “{title}” from the App launcher.",

    // Workspace notices & errors (App.tsx)
    "shell.notice.inputScopeChanged":
      "Input scope changed. Your draft has been kept.",
    "shell.notice.invalidAppTarget":
      "Invalid app target. Your draft has been kept.",
    "shell.notice.createOrScopeUnavailable":
      "Creation or input scope is currently unavailable. Your draft has been kept.",
    "shell.notice.appOrConnectionUnavailable":
      "The app or data connection is currently unavailable. Your draft has been kept.",
    "shell.notice.inputScopeUnavailable":
      "Input scope is currently unavailable. Your draft has been kept.",
    "shell.notice.appViewOpenFailed":
      "Unable to open the app view right now. Existing Library items and drafts are preserved.",
    "shell.notice.invalidOriginalRef":
      "Invalid original reference. Your current location is unchanged.",
    "shell.notice.originalReadAborted":
      "Reading the original was canceled or timed out. Your current location is unchanged.",
    "shell.notice.originalReadFailed": "Unable to read the original right now.",
    "shell.notice.importedImage": "Imported image",
    "shell.notice.importFailed": "Import failed.",
    "shell.notice.stagedDraftChanged":
      "This staged draft has already been published or discarded.",
    "shell.notice.collabAppOpenFailed":
      "Unable to open the Collaborators app right now.",
    "shell.notice.messageNotFound":
      "Original message not found, or you do not have permission to view it.",
    "shell.notice.collaboratorChatUnavailable":
      "This collaborator chat is unavailable.",
    "shell.notice.resourceUnavailable":
      "Resource not found or access denied.",
    "shell.notice.codeAppOpenFailed": "Unable to open the Code app right now.",
    "shell.notice.terminalAppOpenFailed":
      "Unable to open the Terminal app right now.",
    "shell.notice.resendFailed": "Failed to resend message.",
    "shell.notice.enableAppFirst":
      "Enable or connect this app in Apps first.",
    "shell.notice.appOpenFailed": "Unable to open the app right now.",
    "shell.notice.appUninstalled": "Uninstalled “{title}”",
    "shell.notice.appReinstalled": "Reinstalled “{title}”",
    "shell.notice.appCloseFailed": "Failed to close app.",
    "shell.notice.waitSubmission":
      "A message is being submitted. Wait for it to finish before editing drafts.",
    "shell.notice.messageLocateFailed":
      "Unable to locate the original message. Current content and drafts are preserved.",
    "shell.notice.sendFailed": "Failed to send.",
    "shell.notice.originalMessageUnavailable":
      "Original message unavailable. Nothing was resent.",
    "shell.notice.undoArchiveFailed": "Failed to undo archive.",

    // Scope, labels, inspector & connection (App.tsx)
    "shell.scope.draftPrefix": "Draft · {title}",
    "shell.scope.draftNewDoc": "Draft · New document",
    "shell.scope.newDocDraft": "New document draft",
    "shell.scope.browser": "Browser",
    "shell.scope.original": "Original",
    "shell.scope.appView": "App view",
    "shell.scope.noProject": "No project",
    "shell.scope.appTarget": "App target",
    "shell.scope.collaborator": "Collaborator",
    "shell.scope.collaboratorRole": "Collaborator · {role}",
    "shell.scope.application": "App: {title} · {id}@{version}",
    "shell.scope.existingSourceBlocked":
      "This input already includes a source or specialized request. Finish it first; your draft is preserved.",
    "shell.inspector.executions": "Activity",
    "shell.inspector.agentSettings": "{agent} settings",
    "shell.inspector.annotations": "Annotations",
    "shell.inspector.hideTitle": "Hide inspector · {title}",
    "shell.inspector.showTitle": "Show inspector · {title}",
    "shell.connection.appOffline": "App connection lost",
    "shell.connection.agentConnected": "Agent connected",
    "shell.connection.agentError": "Agent connection issue",
    "shell.connection.agentDisconnected": "Agent disconnected",
    "shell.connection.agentErrorSaved": "Agent connection issue · Messages saved",
    "shell.connection.agentConnecting": "Connecting to Agent",
    "shell.connection.agentNotConnectedSaved":
      "Agent not connected · Inputs are saved only",
    "shell.connection.details": "Connection details",
    "shell.cloud.account": "Cloud account",
    "shell.cloud.login": "Sign in",
    "shell.cloud.executionNode": "Execution node",
    "shell.cloud.badgeCloud": "Cloud",
    "shell.cloud.badgeLocal": "Local",

    // Retired project & conversation (App.tsx)
    "shell.project.deletedTitle": "Deleted project",
    "shell.project.archivedTitle": "Archived project",
    "shell.project.retiredDesc":
      "Chats, Library items, and Tasks are preserved. Restore the project to continue working.",
    "shell.project.restore": "Restore project",
    "shell.project.backToList": "Back to Projects",
    "shell.project.deletedBanner":
      "This project was deleted. Data and drafts are preserved.",
    "shell.project.archivedBanner":
      "This project is archived. Data and drafts are preserved.",
    "shell.conversation.currentLabel": "Current chat",
    "shell.conversation.loading": "Loading chat…",
    "shell.conversation.archivedBanner":
      "This chat is archived. History and background work are preserved.",
    "shell.conversation.restore": "Restore chat",

    // Composer (App.tsx)
    "shell.composer.ariaLabel": "AI input",
    "shell.composer.inputAriaLabel": "AI input content",
    "shell.composer.offlineDisabled": "Cannot send while offline",
    "shell.composer.sending": "Sending…",
    "shell.composer.uploading": "Adding attachment…",
    "shell.composer.appViewBlocked": "Cannot send from this app view right now",
    "shell.composer.referencedLibrary": "Referenced items",
    "shell.composer.openDraft": "Open staged draft: {title}",
    "shell.composer.openLibrary": "Open item: {title}",
    "shell.composer.removeRef": "Remove reference: {title}",
    "shell.composer.supplementTarget": "Follow-up target",
    "shell.composer.originalWorkUnavailable": "Original work is no longer available",
    "shell.composer.cancelSupplement": "Cancel follow-up and switch to normal input",
    "shell.composer.removeRefSimple": "Remove reference",
    "shell.composer.attachReadingPosition": "Attach current reading position",
    "shell.composer.saveAsAnnotation": "Save as annotation",
    "shell.composer.switchToQuestion": "Switch to question",
    "shell.composer.noDefaultModel":
      "No default model is configured yet. Set one up to start chatting.",
    "shell.composer.configureModel": "Configure model",
    "shell.composer.dismissNoModel": "Dismiss model setup notice",
    "shell.composer.placeholderSupplement": "Add details for this work…",
    "shell.composer.placeholderAnnotation": "Write an annotation…",
    "shell.composer.placeholderTaskResult":
      "Write the result; submitting will complete this task as you…",
    "shell.composer.placeholderDefault": "Share an idea or keep work moving…",
    "shell.composer.workEndedNote":
      "Original work has ended; follow-up was not delivered. ",
    "shell.composer.sendAsPlainMessage": "Send as normal message",
    "shell.composer.verifyingDelivery":
      "Verifying original delivery; keep this draft and do not send it again.",
    "shell.composer.submitTaskResultBy": "{actor} · Submit task result",
    "shell.composer.scopeSupplement": "Follow up",
    "shell.composer.scopeTaskResult": "Submit task result",
    "shell.composer.cancelTaskResult": "Cancel task result submission",
    "shell.composer.cancelIntent": "Cancel {intent}",
    "shell.composer.cancelScriptRef": "Remove script request reference",
    "shell.composer.removeInputAssociation": "Remove input association",
    "shell.composer.cognitiveAppHeading": "App for this input",
    "shell.composer.dataConnection": "Connection",
    "shell.composer.cognitiveAppUnavailable":
      "The app or data connection is currently unavailable. Target and draft are preserved.",
    "shell.composer.changeInputApp": "Change app for this input",
    "shell.composer.selectInputApp": "Select app for this input",
    "shell.composer.removeInputApp": "Remove app for this input",
    "shell.composer.scriptRequestPrefix": "Script request · ",
    "shell.composer.removeScriptRef": "Remove script request reference",
    "shell.composer.submitResultComplete": "Submit result and complete task",
    "shell.composer.submitResultCompleteRev":
      "Submit & complete · v{revision}",
    "shell.composer.changeToPlainInput": "Switch to normal input",
    "shell.composer.changeToPlainInputHint":
      "Switch to normal input without completing the task",
    "shell.composer.removeIntent": "Remove input intent",
    "shell.composer.intentDisabledReason":
      "This input is linked to dedicated work or is unavailable. Handle the existing draft first.",
    "shell.composer.screenshotTitle":
      "Screenshot input (hold {key} while clicking to hide Morphz)",
    "shell.composer.voiceInput": "Voice input",
    "shell.composer.stopDictation": "Stop dictation",
    "shell.composer.startDictation": "Start dictation",

    // CognitiveOriginalView.tsx
    "shell.original.version": "Version: {version}",
    "shell.original.retryRead": "Retry reading original",
    "shell.original.reread": "Reload original",
    "shell.original.retry": "Retry",
    "shell.original.rereadShort": "Reload",
    "shell.original.ariaLabel": "Original",
    "shell.original.loading": "Loading original…",

    // DesktopCloudMenu.tsx
    "shell.desktopCloud.mainProcessOutdated":
      "The desktop main process is out of date. Quit Morphz completely (⌘Q) and reopen to try again.",
    "shell.desktopCloud.copyUrlFailed":
      "Could not copy authorization link. Use “Reopen browser” instead.",
    "shell.desktopCloud.switchCloudFailed": "Failed to switch to Cloud.",
    "shell.desktopCloud.logoutFailed": "Failed to sign out.",
    "shell.desktopCloud.loggingInEllipsis": "Signing in to Cloud…",
    "shell.desktopCloud.accountPendingInvite": "Cloud account pending activation",
    "shell.desktopCloud.currentAccount": "Current: @{login}",
    "shell.desktopCloud.currentCloud": "Current: Cloud",
    "shell.desktopCloud.currentLocal": "Current: Local",
    "shell.desktopCloud.brand": "Morphz Cloud",
    "shell.desktopCloud.menuLabel": "Cloud menu",
    "shell.desktopCloud.addingAccount": "Adding account",
    "shell.desktopCloud.loggingIn": "Signing in to Cloud",
    "shell.desktopCloud.addingAccountDesc":
      "Choose or sign in to the GitHub account you want to add in the open browser window.",
    "shell.desktopCloud.loggingInDesc":
      "Complete GitHub authorization in the open browser window.",
    "shell.desktopCloud.userCodePrefix": "Code: ",
    "shell.desktopCloud.openExternalUnsupported":
      "Opening an external browser is not supported here.",
    "shell.desktopCloud.openUrlFailed": "Could not open authorization link.",
    "shell.desktopCloud.reopenBrowser": "Reopen browser",
    "shell.desktopCloud.copied": "Copied",
    "shell.desktopCloud.copy": "Copy",
    "shell.desktopCloud.cancelLoginFailed": "Failed to cancel sign-in.",
    "shell.desktopCloud.cancel": "Cancel",
    "shell.desktopCloud.introDesc":
      "Sign in to Cloud to continue your chats across web and mobile. Local data is always kept.",
    "shell.desktopCloud.startLoginFailed": "Could not start Cloud sign-in.",
    "shell.desktopCloud.loginWithGithub": "Sign in with GitHub",
    "shell.desktopCloud.hideEntry": "Hide from top bar",
    "shell.desktopCloud.pendingInvite": "Pending",
    "shell.desktopCloud.inviteRequiredDesc":
      "Enter an invite code to activate Cloud for this account.",
    "shell.desktopCloud.goEnterInvite": "Enter invite code",
    "shell.desktopCloud.addAccount": "Add account",
    "shell.desktopCloud.workspacesAndAccounts": "Workspaces and accounts",
    "shell.desktopCloud.pendingInviteRow": "Pending · Enter invite code",
    "shell.desktopCloud.cloudSyncRow": "Cloud · Synced across devices",
    "shell.desktopCloud.confirmLogoutAria": "Confirm sign out of @{login}",
    "shell.desktopCloud.confirmLogout": "Confirm",
    "shell.desktopCloud.logoutAria": "Sign out of @{login}",
    "shell.desktopCloud.switchLocalFailed": "Failed to switch to local.",
    "shell.desktopCloud.local": "Local",
    "shell.desktopCloud.localOnly": "This device only",
    "shell.desktopCloud.cloudAgentsCount": "Cloud Agents ({count})",
    "shell.desktopCloud.switchCloudAgent": "Switch cloud Agent",
    "shell.desktopCloud.switchCloudAgentFailed": "Failed to switch cloud Agent.",
    "shell.desktopCloud.sourceLocalImported": "Imported",
    "shell.desktopCloud.sourceCloud": "Cloud",
    "shell.desktopCloud.defaultSuffix": " · Default",
    "shell.desktopCloud.uploadLocalAgent": "Upload local Agent to Cloud",

    // Notifications.tsx
    "shell.notifications.modeAll": "All",
    "shell.notifications.modeOff": "Off",
    "shell.notifications.settingsLoadFailed":
      "Unable to load notification settings. Please retry.",
    "shell.notifications.settingsChanged":
      "Notification settings changed. Please choose again.",
    "shell.notifications.settingsSaveUnconfirmed":
      "Notification settings could not be confirmed. Please retry.",
    "shell.notifications.prefsAria": "Notification preferences",
    "shell.notifications.title": "Notifications",
    "shell.notifications.retry": "Retry",
    "shell.notifications.loadingSettings": "Loading notification settings…",
    "shell.notifications.scopeLegend": "Notifications",
    "shell.notifications.scopeHint":
      "Receive task updates, collaboration alerts, and system notices. Turn off to mute unread badges.",
    "shell.notifications.readUnconfirmed":
      "Notification opened, but read status is not confirmed yet.",
    "shell.notifications.syncFailed": "Unable to sync notifications right now.",
    "shell.notifications.triggerUnread": "Notifications, {count} unread",
    "shell.notifications.markAllRead": "Mark all as read",
    "shell.notifications.settingsAria": "Notification settings",
    "shell.notifications.closeAria": "Close notifications",
    "shell.notifications.retrySync": "Retry sync",
    "shell.notifications.itemUnreadAria": "Unread, {title}, {reason}",
    "shell.notifications.itemReadAria": "{title}, {reason}",
    "shell.notifications.permissionDenied":
      "Please sign in again or check task permissions.",
    "shell.notifications.permissionVerifyFailed":
      "Unable to verify task permissions right now. Please retry.",
    "shell.notifications.loading": "Loading notifications…",
    "shell.notifications.empty": "No notifications",

    // OnboardingExperience.tsx
    "shell.onboarding.tourCloudTitle": "Cloud & Local",
    "shell.onboarding.tourCloudDesc":
      "Sign in to Cloud to sync across devices, add multiple accounts, or switch back to local anytime.",
    "shell.onboarding.tourAppearanceTitle": "Appearance & Backdrop",
    "shell.onboarding.tourAppearanceDesc":
      "Switch between light, dark, and accent colors, or pick Ambient, Morpho, or Solid backdrops.",
    "shell.onboarding.tourNavTitle": "Chat, Tasks & Projects",
    "shell.onboarding.tourNavDesc":
      "Switch between Chat, Tasks, Library, and Projects—conversations, docs, and to-dos all live here.",
    "shell.onboarding.tourComposerTitle": "Chat anytime",
    "shell.onboarding.tourComposerDesc":
      "Type, share images or files, dictate by voice, or switch models to turn ideas into action.",
    "shell.onboarding.tourAppsTitle": "Apps within reach",
    "shell.onboarding.tourAppsDesc":
      "Writing, reading, browser, and script studio tools sit right here and connect straight into Chat.",
    "shell.onboarding.switchLocalFailed":
      "Failed to switch to local. Please retry.",
    "shell.onboarding.startCloudLoginFailed":
      "Failed to start Cloud sign-in. Please try again later.",
    "shell.onboarding.inviteFailed":
      "Invite code verification failed. Please check and retry.",
    "shell.onboarding.firstLaunchRegion": "First-launch options",
    "shell.onboarding.subtitle": "Metamorphosis · Self-evolving Agent",
    "shell.onboarding.signedInNeedInvite":
      "Signed in as @{login}. Enter an invite code to enable Cloud.",
    "shell.onboarding.inviteCodeAria": "Beta invite code",
    "shell.onboarding.inviteCodePlaceholder": "Enter invite code",
    "shell.onboarding.enableCloud": "Enable Cloud",
    "shell.onboarding.useLocalFirst": "Use locally first",
    "shell.onboarding.browserAuth":
      "Complete GitHub authorization in your browser",
    "shell.onboarding.browserAuthCode":
      "Complete GitHub authorization in your browser (code: {code})",
    "shell.onboarding.reopenBrowser": "Reopen browser",
    "shell.onboarding.cancelLogin": "Cancel sign-in",
    "shell.onboarding.loginCloud": "Sign in to Cloud",
    "shell.onboarding.back": "Back",
    "shell.onboarding.footnote":
      "Local data stays on this device only. You can sign in to Cloud anytime later.",
    "shell.onboarding.tourDialogAria": "Morphz feature tour",
    "shell.onboarding.tourSkipAria": "Skip feature tour",
    "shell.onboarding.tourSkip": "Skip tour",
    "shell.onboarding.tourPrev": "Previous",
    "shell.onboarding.tourFinish": "Get started",
    "shell.onboarding.tourNext": "Next",

    // PinnedSidebarNav.tsx
    "shell.pinnedNav.removeSidebar": "Remove from sidebar",
    "shell.pinnedNav.removedAnnouncement":
      "Removed shortcut from sidebar; app remains available",
    "shell.pinnedNav.unpinDock": "Remove from Dock",
    "shell.pinnedNav.pinDock": "Pin to Dock",
    "shell.pinnedNav.moveUp": "Move up",
    "shell.pinnedNav.moveDown": "Move down",
    "shell.pinnedNav.reorderedAnnouncement": "Updated sidebar order",
    "shell.pinnedNav.closeApp": "Close app",
    "shell.pinnedNav.menuLabel": "{title} sidebar menu",
    "shell.pinnedNav.pinSidebar": "Pin to sidebar",
    "shell.pinnedNav.pinnedAnnouncement": "Pinned {title} to sidebar",
    "shell.pinnedNav.pinnedGenericAnnouncement": "Pinned to sidebar",
    "shell.pinnedNav.runningMenuLabel": "{title} running menu",
    "shell.pinnedNav.releaseRemoveCompact": "Release to remove",
    "shell.pinnedNav.releaseRemoveFull": "Release to remove shortcut (keeps app)",
    "shell.pinnedNav.releasePinCompact": "Release to pin",
    "shell.pinnedNav.releasePinFull": "Release to pin to sidebar",
    "shell.pinnedNav.dragUpPinCompact": "Drag up to pin",
    "shell.pinnedNav.dragUpPinFull": "Drag up to pin here",
    "shell.pinnedNav.mainNavAria": "Main navigation",
    "shell.pinnedNav.experimentalBadge": "Beta",
    "shell.pinnedNav.collapse": "Collapse {title}",
    "shell.pinnedNav.expand": "Expand {title}",
    "shell.pinnedNav.runningAppsAria": "Running apps",
    "shell.pinnedNav.runningTitleHint": "{title} · Running (drag up to pin)",
    "shell.pinnedNav.closeAppAria": "Close app {title}",
    "shell.pinnedNav.closeAppTitle": "Close {title}",

    // ProductBridge.tsx
    "shell.productBridge.ariaLabel": "Morphz product links",
    "shell.productBridge.currentMyAgent": "Current: My Agent",
    "shell.productBridge.productAndOss": "Product & Open Source",
    "shell.productBridge.productHomePending":
      "Available once the product site launches",
    "shell.productBridge.officialMorphz": "Meet Official Morphz",
    "shell.productBridge.isolationNote":
      "Your workspace is independent from Official Morphz's shared cognition.",

    // ProfileMenu.tsx
    "shell.profile.profile": "Profile",
    "shell.profile.searchLibrary": "Search Library",
    "shell.profile.searchShort": "Search",
    "shell.profile.appearance": "Appearance",
    "shell.profile.appearanceShort": "Theme",
    "shell.profile.notifications": "Notifications",
    "shell.profile.notificationsUnread": "Notifications, {count} unread",
    "shell.profile.cloudAccount": "Cloud account",
    "shell.profile.settings": "Settings",
    "shell.profile.returnHome": "Visit website",
    "shell.profile.homeShort": "Site",
    "shell.profile.logout": "Sign out",
    "shell.profile.logoutShort": "Sign out",
    "shell.profile.menuLabel": "User menu",
    "shell.profile.menuDescription": "{name} · {status}",
    "shell.profile.menuDescriptionUnread":
      "{name} · {status} · {count} unread notifications",

    // UnderstandingPanel.tsx
    "shell.understanding.updatedAt": "Updated {time} · v{revision}",
    "shell.understanding.sourcesSummary": "Sources · {count}",
    "shell.understanding.contentUnavailable": "Content unavailable",
    "shell.understanding.versionUnavailable":
      "This version cannot be opened directly from here",
    "shell.understanding.loading": "Loading project understanding…",
    "shell.understanding.loadFailed":
      "Unable to load current understanding right now.",
    "shell.understanding.retry": "Retry",
    "shell.understanding.empty":
      "No project understanding yet. Ask your Agent in Chat to synthesize one.",
    "shell.understanding.composeCorrect":
      "Please update the shared understanding of this workspace. Corrections or additions: ",
    "shell.understanding.correctBtn": "Correct or add",
    "shell.understanding.composeUpdate":
      "Please update the shared understanding of this workspace based on the latest progress.",
    "shell.understanding.composeCreate":
      "Please synthesize the shared understanding of this workspace, including goals, constraints, and confirmed facts.",
    "shell.understanding.updateBtn": "Update",
    "shell.understanding.createBtn": "Synthesize",
    "shell.understanding.panelTitle": "Understanding",
    "shell.understanding.resizeLabel": "Resize understanding panel",

    // UserInputDialog.tsx
    "shell.userInput.sending": "Sending",
    "shell.userInput.recheck": "Check delivery",
    "shell.userInput.send": "Send",
    "shell.userInput.ariaLabel": "Follow-up question",
    "shell.userInput.closeLater": "Close and reply later",
    "shell.userInput.inputLabelWithOptions":
      "Add details, or type your answer directly",
    "shell.userInput.inputLabelPlain": "Your reply",
    "shell.userInput.clearSelection": "Clear selection",
    "shell.userInput.placeholderWithOptions": "Add details…",
    "shell.userInput.placeholderPlain": "Type your reply…",
    "shell.userInput.noLongerPending":
      "This question is no longer pending or its state is unconfirmed. Your input is kept.",
    "shell.userInput.tooLong": "Reply is too long. Please shorten it before sending.",

    // UserInputDialogHost.tsx
    "shell.userInputHost.permissionDenied":
      "You do not have permission to reply to this task. Your draft is saved. Once access is restored, close and reopen to verify. {detail}",
    "shell.userInputHost.identityChanged":
      "The question's execution identity changed. Switched nothing.",
    "shell.userInputHost.readFailed":
      "Unable to read this question right now. Close and retry.",
    "shell.userInputHost.deliveryUnconfirmed": "Delivery is not confirmed yet.",
    "shell.userInputHost.answerSaved": "{message} Your answer is saved.",
    "shell.userInputHost.answerAndDeliverySaved":
      "{message} Your answer and delivery attempt are saved. Rechecking will not send a duplicate reply.",
    "shell.userInputHost.originalWork": "Original work",
    "shell.userInputHost.reading": "Loading question…",
    "shell.userInputHost.replyNotAllowed":
      "Cannot reply right now. Resume the task and refresh to try again.",
    "shell.userInputHost.paused":
      "Task is paused. Resume the task to reply.",

    // WebCloudAgentMenu.tsx
    "shell.webCloud.sourceLocalImported": "Imported",
    "shell.webCloud.sourceCloud": "Cloud",
    "shell.webCloud.statusRunning": "Online",
    "shell.webCloud.statusSleeping": "Idle",
    "shell.webCloud.statusError": "Error",
    "shell.webCloud.statusReady": "Ready",
    "shell.webCloud.fetchFailed": "Unable to load Agent list.",
    "shell.webCloud.triggerTitle": "Current cloud Agent: {label}",
    "shell.webCloud.menuLabel": "Switch cloud Agent",
    "shell.webCloud.heading": "My cloud Agents",
    "shell.webCloud.selectAgentAria": "Select cloud Agent",
    "shell.webCloud.openNewTabAria": "Open {name} in new tab",
    "shell.webCloud.openNewTabTitle": "Open in new tab",
    "shell.webCloud.manageAgents": "Manage cloud Agents",

    // shell/WorkspaceTopbar.tsx
    "shell.topbar.ariaLabel": "{label} toolbar",
    "shell.topbar.hideSidebarHint": "Hide sidebar (right-click for display mode)",
    "shell.topbar.showSidebarHint": "Show sidebar (right-click for display mode)",
    "shell.topbar.closeNavMenu": "Close navigation menu",
    "shell.topbar.openNavMenu": "Open navigation menu",
    "shell.topbar.historyGroup": "Navigation history",
    "shell.topbar.backAria": "Go back",
    "shell.topbar.backTitle": "Back · ⌘[ / Alt+←",
    "shell.topbar.forwardAria": "Go forward",
    "shell.topbar.forwardTitle": "Forward · ⌘] / Alt+→",
    "shell.topbar.newDocument": "New document",
    "shell.topbar.loadingContent": "Loading content",
  },
});
