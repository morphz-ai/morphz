import { defineMessages } from "../types.js";

export const applicationsMessages = defineMessages({
  zh: {
    // Common / shared across applications domain
    "applications.common.experimentalBadge": "实验版",
    "applications.common.builtinBadge": "内置",
    "applications.common.cancel": "取消",
    "applications.common.save": "保存",
    "applications.common.saving": "保存中…",
    "applications.common.saved": "已保存",
    "applications.common.loading": "加载中…",
    "applications.common.retry": "重试",
    "applications.common.back": "返回",
    "applications.common.install": "安装",
    "applications.common.uninstallApp": "卸载应用",
    "applications.common.confirmUninstall": "确认卸载",
    "applications.common.uninstalling": "卸载中…",
    "applications.common.openInterface": "打开界面",
    "applications.common.openStandaloneInterface": "打开独立界面",
    "applications.common.useForThisInput": "用于本次输入",
    "applications.common.removeFromSidebar": "从左侧栏移除",
    "applications.common.pinToSidebar": "固定到左侧栏",
    "applications.common.removeFromDock": "从 Dock 移除",
    "applications.common.pinToDock": "固定到 Dock",
    "applications.common.shortcutActionsAria": "{title}快捷操作",
    "applications.common.countApps": "{count} 个应用",
    "applications.common.packageFileLabel": "应用包文件",
    "applications.common.uninstallDataImpact":
      "卸载后将停用数据访问权限并从已安装列表移除，已有历史记录会保留。",

    // Experimental apps
    "applications.experimental.reader.title": "阅读",
    "applications.experimental.reader.summary":
      "深度阅读、批注与划线交互仍在完善中",
    "applications.experimental.writing.title": "写作",
    "applications.experimental.writing.summary":
      "文稿工作台、排版与协同流仍在打磨中",
    "applications.experimental.scriptStudio.title": "剧本工作室",
    "applications.experimental.scriptStudio.summary":
      "分集分场与多阶段生成工作流仍在完善中",
    "applications.experimental.terminal.title": "终端",
    "applications.experimental.terminal.summary":
      "交互式终端界面与布局体验仍在完善中",

    // Trust tier & privacy
    "applications.trust.conversation.none": "不读取",
    "applications.trust.conversation.appScoped": "仅本应用对话",
    "applications.trust.conversation.project": "当前项目对话",
    "applications.trust.conversation.all": "全部对话",
    "applications.trust.tier.airGapped.label": "离线运行",
    "applications.trust.tier.airGapped.summary":
      "不连接网络，数据仅留在本机。",
    "applications.trust.tier.connected.label": "联网运行",
    "applications.trust.tier.connected.summary":
      "可访问外部服务，不可读取全部对话与记忆。",
    "applications.trust.loadError": "读取设置失败，请重试。",
    "applications.trust.saveError": "保存失败，请重试。",
    "applications.trust.sectionTitle": "运行方式与隐私",
    "applications.trust.conversationScopeLabel": "对话读取范围",
    "applications.trust.allowMemoryRead": "允许读取记忆",

    // OAuth connection section
    "applications.oauth.startError": "发起授权失败，请检查地址后重试。",
    "applications.oauth.connectedNotice": "账号已连接",
    "applications.oauth.completeError": "完成授权失败，请重试。",
    "applications.oauth.sectionTitle": "账号授权",
    "applications.oauth.status.connected": "已连接",
    "applications.oauth.status.disconnected": "未连接",
    "applications.oauth.currentClientId": "当前账号标识：{clientId}",
    "applications.oauth.reauthorize": "重新授权",
    "applications.oauth.connectAccount": "连接账号",
    "applications.oauth.authorizeEndpoint": "授权地址",
    "applications.oauth.tokenEndpoint": "令牌地址",
    "applications.oauth.clientId": "客户端标识",
    "applications.oauth.clientIdPlaceholder": "输入客户端标识",
    "applications.oauth.scope": "权限范围",
    "applications.oauth.scopePlaceholder": "可选，多个范围用空格分隔",
    "applications.oauth.opening": "正在打开…",
    "applications.oauth.goAuthorize": "前往授权",
    "applications.oauth.pendingHint":
      "已在浏览器打开授权页面，确认后点击下方完成连接。",
    "applications.oauth.callbackLabel": "回调地址或授权码",
    "applications.oauth.callbackPlaceholder": "自动接收回调时可留空",
    "applications.oauth.connecting": "连接中…",
    "applications.oauth.completeConnection": "完成连接",

    // Cognitive document view
    "applications.document.unavailable":
      "应用界面已失效或未能加载，已保存的现场与草稿仍保留。",
    "applications.document.loading": "正在加载应用界面…",
    "applications.document.refresh": "刷新界面",
    "applications.document.close": "关闭界面",
    "applications.document.moreActions": "更多界面操作",

    // Cognitive application choices & picker
    "applications.choices.helpView":
      "明确选择此界面的数据连接；不会授权新访问、开始任务或发送输入。",
    "applications.choices.helpInput":
      "选择应用和数据连接，仅用于本次输入；不会打开界面或开始工作。",
    "applications.choices.empty":
      "当前没有可选择的应用，原草稿和应用目标仍保留。",
    "applications.choices.guiAbsent": "此应用没有独立界面。",
    "applications.choices.guiAvailable": "可打开独立界面，也可用于本次输入。",
    "applications.choices.guiUnavailable": "应用界面尚未开放，仍可用于本次输入。",
    "applications.choices.actionOpen": "打开",
    "applications.choices.actionUse": "使用",
    "applications.choices.connectionAria":
      "{action}{title} {version}，数据连接 {connectionId}",
    "applications.choices.titleViewActive":
      "打开已获权的独立界面，不发送或开始执行",
    "applications.choices.titleInputActive": "仅指定下一次输入，不发送或开始执行",
    "applications.choices.titleConnectionUnavailable": "此数据连接已停用或不可用",
    "applications.choices.connectionLabel": "数据连接 {connectionId}",
    "applications.choices.stateActiveSuffix": " · 已启用",
    "applications.choices.stateDisabledSuffix": " · 已停用",
    "applications.choices.stateUnavailableSuffix": " · 不可用",
    "applications.choices.pickerTitleView": "打开应用界面",
    "applications.choices.pickerTitleInput": "本次输入使用的应用",
    "applications.choices.pickerCloseAria": "关闭应用选择",
    "applications.choices.clearSelection": "不使用应用",

    // Application dock
    "applications.dock.ariaLabel": "应用 Dock",
    "applications.dock.expand": "展开应用 Dock",
    "applications.dock.collapse": "收起应用 Dock",
    "applications.dock.closeApp": "关闭应用",
    "applications.dock.closeAppNamed": "关闭应用 {title}",
    "applications.dock.closeNamed": "关闭 {title}",
    "applications.dock.dragRemoveHint": "移除快捷入口（保留应用）",
    "applications.dock.launchError": "应用暂时无法打开。",
    "applications.dock.openNamed": "打开{title}",
    "applications.dock.cognitiveAria": "{action}：{title} {version}",
    "applications.dock.cognitiveTitle": "{title} {version} · {action}",
    "applications.dock.shortcutDragDescription":
      "拖动调整顺序，拖出仅移除快捷入口；也可按 Alt 加左右方向键排序，Delete 取消固定",
    "applications.dock.runningAppsAria": "运行中的应用",
    "applications.dock.switchToRunningAria": "切换到运行中的{title}",
    "applications.dock.runningTitle": "{title} · 运行中",
    "applications.dock.allApps": "全部应用",
    "applications.dock.chooseApp": "选择应用",
    "applications.dock.authorizedAppsAria": "已授权应用",
    "applications.dock.launcherDragDescription":
      "拖到 Dock 或左侧栏固定；右键或长按打开快捷菜单",
    "applications.dock.manageApps": "管理应用",

    // Builtin application titles
    "applications.builtin.objects.title": "内容",
    "applications.builtin.browser.title": "浏览器",
    "applications.builtin.writing.title": "写作",
    "applications.builtin.monitor.title": "活动监视器",
    "applications.builtin.routines.title": "日常",
    "applications.builtin.cognition.title": "认知",
    "applications.builtin.collaborators.title": "协作",
    "applications.builtin.reader.title": "阅读",
    "applications.builtin.scriptStudio.title": "剧本工作室",

    // Application host
    "applications.host.stripAria": "{title}的应用",
    "applications.host.backToSpaceOverview": "返回 {title} 概览",
    "applications.host.backToAppOverview": "返回{title}总览",
    "applications.host.manageTitle": "应用管理",
    "applications.host.viewProjectContentAria": "查看项目内容",
    "applications.host.viewSpaceContentTitle": "查看{title}的内容列表",
    "applications.host.projectContent": "项目内容",
    "applications.host.installApp": "安装应用",
    "applications.host.workspaceAria": "认知应用工作空间",
    "applications.host.sectionAria": "应用",
    "applications.host.installedHeading": "已安装",
    "applications.host.searchLabel": "查找应用",
    "applications.host.searchClearLabel": "清除应用搜索",
    "applications.host.connectApp": "接入应用",
    "applications.host.listAria": "应用列表",
    "applications.host.pinnedToSidebar": "已固定到左侧栏",
    "applications.host.pinnedToDock": "已固定到 Dock",
    "applications.host.tileDragDescription":
      "拖到左侧栏固定；或通过右上角菜单管理快捷入口",
    "applications.host.cognitiveTileAria": "{action}：{title} {version}",
    "applications.host.cognitiveTitleView": "明确选择数据连接后打开界面，不开始工作",
    "applications.host.cognitiveTitleInput": "用于本次输入，不打开界面或开始工作",
    "applications.host.tilePinnedAnnouncement": "已固定到左侧栏",
    "applications.host.manageShortcutAria": "管理{title}快捷入口",
    "applications.host.noMatches": "未找到匹配的应用",
    "applications.host.clearSearch": "清除搜索",
    "applications.host.reinstallHeading": "可重新安装",
    "applications.host.reinstallListAria": "可重新安装的应用",
    "applications.host.installNamedAria": "安装 {title}",
    "applications.host.dragDropToPin": "松开固定到左侧栏",
    "applications.host.dragToPin": "拖到左侧栏固定",
    "applications.host.cognitiveUiAbsent":
      "此应用没有独立界面，原应用现场和草稿已保留。",
    "applications.host.cognitiveUiUnavailable":
      "应用界面尚未开放，原应用现场和草稿已保留。",
    "applications.host.backToAppManager": "返回应用管理",
    "applications.host.backToProject": "返回项目",
    "applications.host.returnLabelProject": "项目",
    "applications.host.returnToWorkspace": "返回工作空间",
    "applications.host.packageTooLarge":
      "应用包超过 1.5 MB，请将大文件保存为工作对象。",
    "applications.host.cannotImportBuiltin": "不能导入内置应用。",
    "applications.host.invalidPackage": "应用包无效。",
    "applications.host.uninstallDialogAria": "确认卸载应用",
    "applications.host.uninstallDialogTitle": "卸载 {title}",
    "applications.host.cancelUninstallAria": "取消卸载",
    "applications.host.uninstallBuiltinImpact":
      "卸载后将关闭当前打开的窗口，并从左侧栏和 Dock 移除。随时可以在下方「可重新安装」中恢复。",
    "applications.host.uninstallUiOnlyImpact":
      "卸载后将关闭相关窗口并删除此应用包。",
    "applications.host.uninstallFailed": "卸载应用失败。",
    "applications.host.installDialogAria": "确认安装应用",
    "applications.host.installDialogTitle": "安装 {title}",
    "applications.host.cancelInstallAria": "取消安装",
    "applications.host.containsExecutableUi": "包含可执行界面代码",
    "applications.host.perm.artifactsRead": "读取所在工作空间的对象",
    "applications.host.perm.artifactsWrite":
      "创建、修订和关联所在工作空间的对象",
    "applications.host.perm.inputCompose": "填入输入草稿",
    "applications.host.sandboxRestrictions":
      "不能直接访问文件系统、账号、网络、相机或麦克风。",
    "applications.host.installing": "安装中…",
    "applications.host.allowAndInstall": "允许并安装",
    "applications.host.sandbox.notActive": "应用当前未激活。",
    "applications.host.sandbox.noReadPermission": "应用没有读取权限。",
    "applications.host.sandbox.objectNotInWorkspace":
      "对象不在这个工作空间中。",
    "applications.host.sandbox.noInputPermission": "应用没有输入权限。",
    "applications.host.sandbox.referencedVersionMissing": "引用的版本不存在。",
    "applications.host.sandbox.commentUnavailable":
      "暂时无法添加评论，请稍后重试。",
    "applications.host.sandbox.objectVersionMissing": "对象版本不存在。",
    "applications.host.sandbox.scopeChanged":
      "应用或输入范围已切换，请重新准备输入；原草稿已保留。",
    "applications.host.sandbox.noPrepareInputPermission":
      "应用当前没有准备该输入的权限。",
    "applications.host.sandbox.noWritePermission": "应用没有写入权限。",
    "applications.host.sandbox.noOperationPermission":
      "应用没有执行此操作的权限。",
    "applications.host.sandbox.crossWorkspaceForbidden":
      "应用不能操作其他工作空间。",
    "applications.host.sandbox.cannotStartTaskExecution":
      "应用不能直接启动事项执行。",
    "applications.host.sandbox.cannotChangeTaskExecution":
      "应用不能直接更改事项执行。",
    "applications.host.sandbox.requestFailed": "请求失败。",
    "applications.host.sandbox.iframeTitle": "{title}应用界面",
    "applications.host.sandbox.loadError":
      "应用界面未能加载，已保存的内容仍保留。",

    // Cognitive app manager
    "applications.manager.installation.active": "已安装",
    "applications.manager.installation.disabled": "安装已停用",
    "applications.manager.installation.unavailable": "安装不可用",
    "applications.manager.connection.active": "已启用",
    "applications.manager.connection.disabled": "已停用",
    "applications.manager.connection.unavailable": "不可用",
    "applications.manager.effect.read": "读取",
    "applications.manager.effect.write": "写入",
    "applications.manager.effect.execute": "执行",
    "applications.manager.scope.project": "当前项目",
    "applications.manager.scope.objects": "指定原件",
    "applications.manager.access.none": "尚未允许数据访问",
    "applications.manager.access.active": "已允许数据访问",
    "applications.manager.access.disabled": "数据访问权限已关闭",
    "applications.manager.error.cancelled": "操作已取消。",
    "applications.manager.error.timeoutOrCancelled":
      "等待已取消或超时；已提交的操作不会回滚，请核对原操作。",
    "applications.manager.error.generic":
      "操作未完成，请检查文件、标识和当前权限后再试。",
    "applications.manager.error.invalidDefinitionRequest": "定义请求无效。",
    "applications.manager.error.definitionChanged": "定义已变化。",
    "applications.manager.notice.savedRefreshFailed": "已保存，目录刷新失败。",
    "applications.manager.notice.uninstalled": "已卸载应用",
    "applications.manager.notice.uninstalledRefreshFailed":
      "已卸载应用，目录刷新失败。",
    "applications.manager.notice.noLocalRetryRecord":
      "本窗口没有这个目标的重试记录；这不证明原请求未提交。",
    "applications.manager.notice.foundOriginalConnection":
      "已找到原连接请求；请核对原参数后按原请求重试。",
    "applications.manager.notice.originalRequestChangedLocal":
      "本机原请求已变化；请重新核对，尚未发送连接请求。",
    "applications.manager.notice.connectedCleanupFailed":
      "连接操作已确认，本机重试记录未能清理；请勿重复创建连接。",
    "applications.manager.notice.connected": "连接操作已确认",
    "applications.manager.notice.connectedRefreshFailed":
      "连接操作已确认，目录刷新失败。",
    "applications.manager.error.fileTooLarge": "文件超过限制。",
    "applications.manager.error.notStandaloneUi": "不是独立界面包。",
    "applications.manager.error.packageTooLarge": "应用包超过大小限制。",
    "applications.manager.error.invalidPackageFile":
      "不是有效的 Morphz 应用包文件。",
    "applications.manager.error.packageIdMismatch": "应用包声明与标识不匹配。",
    "applications.manager.error.incompleteAsset": "应用包资源描述不完整。",
    "applications.manager.error.assetVerifyFailed": "应用资源校验失败：{path}",
    "applications.manager.notice.packageImported": "已导入应用包。",
    "applications.manager.notice.installedCleanupFailed":
      "应用已安装，本机操作标识未能清理，请勿重复安装。",
    "applications.manager.notice.addedNoAccess":
      "已接入，尚未新增数据访问权限。",
    "applications.manager.notice.addedRefreshFailed":
      "已接入，目录刷新失败；尚未新增数据访问权限。",
    "applications.manager.error.originalRequestChanged": "原请求已变化。",
    "applications.manager.notice.forgotRetryRecord":
      "已放弃本机重试记录；未撤销任何连接。",
    "applications.manager.notice.forgetRetryFailed":
      "未能清理原本机记录；没有撤销连接，也没有创建新连接。",
    "applications.manager.title": "管理应用",
    "applications.manager.closeAria": "关闭应用管理",
    "applications.manager.modesAria": "应用管理分类",
    "applications.manager.modeRegistered": "已接入",
    "applications.manager.modeAdd": "添加应用",
    "applications.manager.uncertainAria": "原连接请求",
    "applications.manager.uncertainTitle": "连接结果待核对",
    "applications.manager.field.app": "应用",
    "applications.manager.field.version": "版本",
    "applications.manager.field.definitionHash": "定义摘要",
    "applications.manager.field.serviceId": "服务标识",
    "applications.manager.field.dataAuthority": "数据保存方",
    "applications.manager.field.connectionId": "连接标识",
    "applications.manager.field.originalGrantRevision": "原权限修订",
    "applications.manager.field.unspecified": "未指定",
    "applications.manager.field.originalConnectionRevision": "原连接修订",
    "applications.manager.uncertainHint":
      "重试会提交完整原请求；如果原请求尚未提交，仍可能创建连接。",
    "applications.manager.retryOriginal": "按原请求重试",
    "applications.manager.stopRetrying": "不再重试",
    "applications.manager.forgetGroupAria": "确认放弃本机重试",
    "applications.manager.forgetWarning":
      "原请求可能已经提交。放弃本机重试记录不会撤销旧连接；再次创建可能产生第二条连接。",
    "applications.manager.keepOriginalRecord": "保留原记录",
    "applications.manager.confirmForgetRetry": "确认放弃本机重试",
    "applications.manager.registeredAria": "已接入应用",
    "applications.manager.emptyTitle": "尚未接入应用",
    "applications.manager.emptyDescription":
      "可从文件安装或登记已有应用，在这里管理数据访问权限。",
    "applications.manager.chooseAddMethod": "选择接入方式",
    "applications.manager.searchLabel": "查找已接入应用",
    "applications.manager.searchPlaceholder": "名称、ID 或版本",
    "applications.manager.noMatches": "没有匹配的应用",
    "applications.manager.detailAria": "应用详情",
    "applications.manager.dataAccessTitle": "数据访问权限",
    "applications.manager.disableDataAccess": "关闭数据访问",
    "applications.manager.enableDataAccess": "允许数据访问",
    "applications.manager.dataAccessHint":
      "仅允许在本人获权范围内使用这些能力；不改变任务批准方式。",
    "applications.manager.connectionsTitle": "数据连接",
    "applications.manager.connectionLabel": "连接",
    "applications.manager.disableConnection": "停用连接",
    "applications.manager.enableConnection": "启用连接",
    "applications.manager.noConnections": "尚未建立连接",
    "applications.manager.createConnection": "建立连接",
    "applications.manager.error.invalidConnectionId":
      "连接标识无效，尚未发送连接请求。",
    "applications.manager.dataAuthorityIdLabel": "数据保存方标识",
    "applications.manager.createConnectionNeedAccess":
      "请先在上方开启「允许数据访问」，再建立连接。",
    "applications.manager.createConnectionHint":
      "使用服务提供方给出的公开标识；连接地址与凭据须由宿主预先配置。",
    "applications.manager.viewRetryRecord": "查看原重试记录",
    "applications.manager.confirmUninstallAria": "确认卸载认知应用",
    "applications.manager.uninstallHint": "从此工作空间移除此应用版本。",
    "applications.manager.readingDefinition": "正在读取定义…",
    "applications.manager.readDefinitionFailed": "未能读取该应用的定义。",
    "applications.manager.selectToReadDefinition": "请选择该应用以读取定义",
    "applications.manager.retryRead": "重试读取",
    "applications.manager.selectAppPlaceholder":
      "选择应用，查看能力与数据访问权限",
    "applications.manager.addFromFiles": "从文件安装",
    "applications.manager.addFromPackage": "导入应用包",
    "applications.manager.addByRegister": "登记已安装应用",
    "applications.manager.reselectPackage": "重新选择应用包…",
    "applications.manager.selectPackage": "选择应用包…",
    "applications.manager.noFileSelected": "未选择文件",
    "applications.manager.packageSummary": "包含 {count} 个资源 · 约 {sizeKb} KB",
    "applications.manager.sensitiveCapConfirm":
      "此应用需要管理共享成员或消息通道绑定。授权后仅允许你本人在前台操作，不会自动向后台任务或智能体开放。",
    "applications.manager.definitionJsonLabel": "应用定义 JSON",
    "applications.manager.reselectFile": "重新选择文件…",
    "applications.manager.selectJsonFile": "选择 JSON 文件…",
    "applications.manager.uiManifestJsonLabel": "界面包 JSON",
    "applications.manager.filesExecutableHint":
      "此应用包含可执行界面代码；安装仅保存已选择的精确版本。",
    "applications.manager.appIdLabel": "应用标识",
    "applications.manager.definitionSha256Label": "定义 SHA-256",
    "applications.manager.registerHint":
      "使用明确交付的应用标识、版本及完整定义哈希，不读取他人界面字节。",
    "applications.manager.configurePermissions": "配置权限与连接",
    "applications.manager.addAnotherApp": "继续添加其他应用",
    "applications.manager.adding": "正在接入…",
    "applications.manager.registerApp": "登记应用",
    "applications.manager.installApp": "安装应用",
    "applications.manager.capabilitiesAria": "应用能力",
    "applications.manager.hasStandaloneUi": "包含独立界面",
    "applications.manager.noStandaloneUi": "无独立界面",
    "applications.manager.harnessInfo": " · 执行方式 {id} {version}",
    "applications.manager.harnessDefault": " · 使用默认执行方式",
  },
  en: {
    // Common / shared across applications domain
    "applications.common.experimentalBadge": "Experimental",
    "applications.common.builtinBadge": "Built-in",
    "applications.common.cancel": "Cancel",
    "applications.common.save": "Save",
    "applications.common.saving": "Saving…",
    "applications.common.saved": "Saved",
    "applications.common.loading": "Loading…",
    "applications.common.retry": "Retry",
    "applications.common.back": "Back",
    "applications.common.install": "Install",
    "applications.common.uninstallApp": "Uninstall app",
    "applications.common.confirmUninstall": "Uninstall",
    "applications.common.uninstalling": "Uninstalling…",
    "applications.common.openInterface": "Open view",
    "applications.common.openStandaloneInterface": "Open app view",
    "applications.common.useForThisInput": "Use for this input",
    "applications.common.removeFromSidebar": "Remove from sidebar",
    "applications.common.pinToSidebar": "Pin to sidebar",
    "applications.common.removeFromDock": "Remove from Dock",
    "applications.common.pinToDock": "Pin to Dock",
    "applications.common.shortcutActionsAria": "{title} quick actions",
    "applications.common.countApps": "{count} apps",
    "applications.common.packageFileLabel": "App package file",
    "applications.common.uninstallDataImpact":
      "Uninstalling disables data access and removes this app from the installed list. Existing history will be preserved.",

    // Experimental apps
    "applications.experimental.reader.title": "Reader",
    "applications.experimental.reader.summary":
      "Deep reading, annotations, and highlighting are still being refined",
    "applications.experimental.writing.title": "Writer",
    "applications.experimental.writing.summary":
      "Document studio, typography, and collaboration workflows are still being polished",
    "applications.experimental.scriptStudio.title": "Script Studio",
    "applications.experimental.scriptStudio.summary":
      "Episode breakdown and multi-stage generation workflows are still being refined",
    "applications.experimental.terminal.title": "Terminal",
    "applications.experimental.terminal.summary":
      "Interactive terminal UI and layout experience are still being refined",

    // Trust tier & privacy
    "applications.trust.conversation.none": "No access",
    "applications.trust.conversation.appScoped": "App chats only",
    "applications.trust.conversation.project": "Current project chats",
    "applications.trust.conversation.all": "All chats",
    "applications.trust.tier.airGapped.label": "Offline",
    "applications.trust.tier.airGapped.summary":
      "No network access. Data stays on this device.",
    "applications.trust.tier.connected.label": "Connected",
    "applications.trust.tier.connected.summary":
      "Can access external services. Cannot read all chats or memory.",
    "applications.trust.loadError": "Failed to load settings. Please retry.",
    "applications.trust.saveError": "Failed to save settings. Please retry.",
    "applications.trust.sectionTitle": "Runtime & privacy",
    "applications.trust.conversationScopeLabel": "Chat read scope",
    "applications.trust.allowMemoryRead": "Allow memory access",

    // OAuth connection section
    "applications.oauth.startError":
      "Failed to start authorization. Check the URLs and retry.",
    "applications.oauth.connectedNotice": "Account connected",
    "applications.oauth.completeError":
      "Failed to complete authorization. Please retry.",
    "applications.oauth.sectionTitle": "Account authorization",
    "applications.oauth.status.connected": "Connected",
    "applications.oauth.status.disconnected": "Not connected",
    "applications.oauth.currentClientId": "Current client ID: {clientId}",
    "applications.oauth.reauthorize": "Reauthorize",
    "applications.oauth.connectAccount": "Connect account",
    "applications.oauth.authorizeEndpoint": "Authorization URL",
    "applications.oauth.tokenEndpoint": "Token URL",
    "applications.oauth.clientId": "Client ID",
    "applications.oauth.clientIdPlaceholder": "Enter client ID",
    "applications.oauth.scope": "Scopes",
    "applications.oauth.scopePlaceholder":
      "Optional, separate multiple scopes with spaces",
    "applications.oauth.opening": "Opening…",
    "applications.oauth.goAuthorize": "Continue to authorize",
    "applications.oauth.pendingHint":
      "The authorization page opened in your browser. Confirm there, then click below to finish connecting.",
    "applications.oauth.callbackLabel": "Callback URL or authorization code",
    "applications.oauth.callbackPlaceholder":
      "Leave blank if received automatically",
    "applications.oauth.connecting": "Connecting…",
    "applications.oauth.completeConnection": "Complete connection",

    // Cognitive document view
    "applications.document.unavailable":
      "This app view is unavailable or failed to load. Saved state and drafts are preserved.",
    "applications.document.loading": "Loading app view…",
    "applications.document.refresh": "Refresh view",
    "applications.document.close": "Close view",
    "applications.document.moreActions": "More view actions",

    // Cognitive application choices & picker
    "applications.choices.helpView":
      "Explicitly choose a data connection for this view. This does not grant new access, start tasks, or send input.",
    "applications.choices.helpInput":
      "Choose an app and data connection for this input only. This does not open a view or start work.",
    "applications.choices.empty":
      "No apps are available to choose. Your draft and target remain preserved.",
    "applications.choices.guiAbsent": "This app has no standalone view.",
    "applications.choices.guiAvailable":
      "Supports opening a standalone view or using for this input.",
    "applications.choices.guiUnavailable":
      "The app view is not available yet, but it can still be used for this input.",
    "applications.choices.actionOpen": "Open",
    "applications.choices.actionUse": "Use",
    "applications.choices.connectionAria":
      "{action} {title} {version}, data connection {connectionId}",
    "applications.choices.titleViewActive":
      "Open the authorized app view without sending or starting execution",
    "applications.choices.titleInputActive":
      "Target only the next input without sending or starting execution",
    "applications.choices.titleConnectionUnavailable":
      "This data connection is disabled or unavailable",
    "applications.choices.connectionLabel": "Data connection {connectionId}",
    "applications.choices.stateActiveSuffix": " · Active",
    "applications.choices.stateDisabledSuffix": " · Disabled",
    "applications.choices.stateUnavailableSuffix": " · Unavailable",
    "applications.choices.pickerTitleView": "Open app view",
    "applications.choices.pickerTitleInput": "App for this input",
    "applications.choices.pickerCloseAria": "Close app picker",
    "applications.choices.clearSelection": "Do not use an app",

    // Application dock
    "applications.dock.ariaLabel": "App Dock",
    "applications.dock.expand": "Expand App Dock",
    "applications.dock.collapse": "Collapse App Dock",
    "applications.dock.closeApp": "Close app",
    "applications.dock.closeAppNamed": "Close app {title}",
    "applications.dock.closeNamed": "Close {title}",
    "applications.dock.dragRemoveHint": "Remove shortcut (keeps app)",
    "applications.dock.launchError": "Unable to open this app right now.",
    "applications.dock.openNamed": "Open {title}",
    "applications.dock.cognitiveAria": "{action}: {title} {version}",
    "applications.dock.cognitiveTitle": "{title} {version} · {action}",
    "applications.dock.shortcutDragDescription":
      "Drag to reorder or drag out to remove shortcut. You can also press Alt with Left/Right arrows to reorder, or Delete to unpin.",
    "applications.dock.runningAppsAria": "Running apps",
    "applications.dock.switchToRunningAria": "Switch to running {title}",
    "applications.dock.runningTitle": "{title} · Running",
    "applications.dock.allApps": "All apps",
    "applications.dock.chooseApp": "Choose app",
    "applications.dock.authorizedAppsAria": "Authorized apps",
    "applications.dock.launcherDragDescription":
      "Drag to the Dock or sidebar to pin. Right-click or long-press for quick actions.",
    "applications.dock.manageApps": "Manage apps",

    // Builtin application titles
    "applications.builtin.objects.title": "Content",
    "applications.builtin.browser.title": "Browser",
    "applications.builtin.writing.title": "Writing",
    "applications.builtin.monitor.title": "Activity Monitor",
    "applications.builtin.routines.title": "Routines",
    "applications.builtin.cognition.title": "Cognition",
    "applications.builtin.collaborators.title": "Collaborators",
    "applications.builtin.reader.title": "Reader",
    "applications.builtin.scriptStudio.title": "Script Studio",

    // Application host
    "applications.host.stripAria": "{title} apps",
    "applications.host.backToSpaceOverview": "Back to {title} overview",
    "applications.host.backToAppOverview": "Back to {title} overview",
    "applications.host.manageTitle": "Apps",
    "applications.host.viewProjectContentAria": "View project content",
    "applications.host.viewSpaceContentTitle": "View content list for {title}",
    "applications.host.projectContent": "Project content",
    "applications.host.installApp": "Install app",
    "applications.host.workspaceAria": "Cognitive app workspace",
    "applications.host.sectionAria": "Apps",
    "applications.host.installedHeading": "Installed",
    "applications.host.searchLabel": "Find apps",
    "applications.host.searchClearLabel": "Clear app search",
    "applications.host.connectApp": "Add app",
    "applications.host.listAria": "App list",
    "applications.host.pinnedToSidebar": "Pinned to sidebar",
    "applications.host.pinnedToDock": "Pinned to Dock",
    "applications.host.tileDragDescription":
      "Drag to the sidebar to pin, or use the top-right menu to manage shortcuts",
    "applications.host.cognitiveTileAria": "{action}: {title} {version}",
    "applications.host.cognitiveTitleView":
      "Choose a data connection to open the view without starting work",
    "applications.host.cognitiveTitleInput":
      "Use for this input without opening a view or starting work",
    "applications.host.tilePinnedAnnouncement": "Pinned to sidebar",
    "applications.host.manageShortcutAria": "Manage {title} shortcuts",
    "applications.host.noMatches": "No matching apps found",
    "applications.host.clearSearch": "Clear search",
    "applications.host.reinstallHeading": "Available to reinstall",
    "applications.host.reinstallListAria": "Apps available to reinstall",
    "applications.host.installNamedAria": "Install {title}",
    "applications.host.dragDropToPin": "Release to pin to sidebar",
    "applications.host.dragToPin": "Drag to sidebar to pin",
    "applications.host.cognitiveUiAbsent":
      "This app has no standalone view. Its saved state and drafts are preserved.",
    "applications.host.cognitiveUiUnavailable":
      "This app view is not available yet. Its saved state and drafts are preserved.",
    "applications.host.backToAppManager": "Back to Apps",
    "applications.host.backToProject": "Back to project",
    "applications.host.returnLabelProject": "Projects",
    "applications.host.returnToWorkspace": "Back to workspace",
    "applications.host.packageTooLarge":
      "App package exceeds 1.5 MB. Save large files as workspace items.",
    "applications.host.cannotImportBuiltin": "Built-in apps cannot be imported.",
    "applications.host.invalidPackage": "Invalid app package.",
    "applications.host.uninstallDialogAria": "Confirm uninstall app",
    "applications.host.uninstallDialogTitle": "Uninstall {title}",
    "applications.host.cancelUninstallAria": "Cancel uninstall",
    "applications.host.uninstallBuiltinImpact":
      "Uninstalling closes open windows and removes it from the sidebar and Dock. You can restore it anytime under \"Available to reinstall\" below.",
    "applications.host.uninstallUiOnlyImpact":
      "Uninstalling closes related windows and deletes this app package.",
    "applications.host.uninstallFailed": "Failed to uninstall app.",
    "applications.host.installDialogAria": "Confirm install app",
    "applications.host.installDialogTitle": "Install {title}",
    "applications.host.cancelInstallAria": "Cancel install",
    "applications.host.containsExecutableUi": "Contains executable UI code",
    "applications.host.perm.artifactsRead": "Read objects in this workspace",
    "applications.host.perm.artifactsWrite":
      "Create, revise, and link objects in this workspace",
    "applications.host.perm.inputCompose": "Insert content into the input draft",
    "applications.host.sandboxRestrictions":
      "Cannot directly access your file system, accounts, network, camera, or microphone.",
    "applications.host.installing": "Installing…",
    "applications.host.allowAndInstall": "Allow & install",
    "applications.host.sandbox.notActive": "App is not currently active.",
    "applications.host.sandbox.noReadPermission":
      "App does not have read permission.",
    "applications.host.sandbox.objectNotInWorkspace":
      "Object is not in this workspace.",
    "applications.host.sandbox.noInputPermission":
      "App does not have input permission.",
    "applications.host.sandbox.referencedVersionMissing":
      "Referenced version does not exist.",
    "applications.host.sandbox.commentUnavailable":
      "Unable to add a comment right now. Please try again later.",
    "applications.host.sandbox.objectVersionMissing":
      "Object version does not exist.",
    "applications.host.sandbox.scopeChanged":
      "The app or input scope changed. Prepare the input again; your draft is preserved.",
    "applications.host.sandbox.noPrepareInputPermission":
      "App does not currently have permission to prepare this input.",
    "applications.host.sandbox.noWritePermission":
      "App does not have write permission.",
    "applications.host.sandbox.noOperationPermission":
      "App does not have permission to perform this action.",
    "applications.host.sandbox.crossWorkspaceForbidden":
      "App cannot operate on another workspace.",
    "applications.host.sandbox.cannotStartTaskExecution":
      "App cannot directly start task execution.",
    "applications.host.sandbox.cannotChangeTaskExecution":
      "App cannot directly modify task execution.",
    "applications.host.sandbox.requestFailed": "Request failed.",
    "applications.host.sandbox.iframeTitle": "{title} app view",
    "applications.host.sandbox.loadError":
      "Failed to load app view. Saved content is preserved.",

    // Cognitive app manager
    "applications.manager.installation.active": "Installed",
    "applications.manager.installation.disabled": "Disabled",
    "applications.manager.installation.unavailable": "Unavailable",
    "applications.manager.connection.active": "Active",
    "applications.manager.connection.disabled": "Disabled",
    "applications.manager.connection.unavailable": "Unavailable",
    "applications.manager.effect.read": "Read",
    "applications.manager.effect.write": "Write",
    "applications.manager.effect.execute": "Execute",
    "applications.manager.scope.project": "Current project",
    "applications.manager.scope.objects": "Specified items",
    "applications.manager.access.none": "Data access not allowed yet",
    "applications.manager.access.active": "Data access allowed",
    "applications.manager.access.disabled": "Data access disabled",
    "applications.manager.error.cancelled": "Operation cancelled.",
    "applications.manager.error.timeoutOrCancelled":
      "Request was cancelled or timed out. Submitted actions will not roll back; verify the original operation.",
    "applications.manager.error.generic":
      "Operation did not complete. Check the files, identifiers, and permissions and try again.",
    "applications.manager.error.invalidDefinitionRequest":
      "Invalid definition request.",
    "applications.manager.error.definitionChanged": "Definition has changed.",
    "applications.manager.notice.savedRefreshFailed":
      "Saved, but failed to refresh the catalog.",
    "applications.manager.notice.uninstalled": "App uninstalled",
    "applications.manager.notice.uninstalledRefreshFailed":
      "App uninstalled, but failed to refresh the catalog.",
    "applications.manager.notice.noLocalRetryRecord":
      "No retry record for this target in this window. This does not prove the original request was not submitted.",
    "applications.manager.notice.foundOriginalConnection":
      "Found the original connection request. Review its parameters before retrying.",
    "applications.manager.notice.originalRequestChangedLocal":
      "The local original request changed. Review it again; no connection request was sent.",
    "applications.manager.notice.connectedCleanupFailed":
      "Connection confirmed, but failed to clear the local retry record. Do not create the connection again.",
    "applications.manager.notice.connected": "Connection confirmed",
    "applications.manager.notice.connectedRefreshFailed":
      "Connection confirmed, but failed to refresh the catalog.",
    "applications.manager.error.fileTooLarge": "File exceeds size limit.",
    "applications.manager.error.notStandaloneUi":
      "Not a standalone UI manifest package.",
    "applications.manager.error.packageTooLarge":
      "App package exceeds size limit.",
    "applications.manager.error.invalidPackageFile":
      "Not a valid Morphz app package file.",
    "applications.manager.error.packageIdMismatch":
      "Package manifest does not match declared ID or version.",
    "applications.manager.error.incompleteAsset":
      "Incomplete package asset metadata.",
    "applications.manager.error.assetVerifyFailed":
      "Asset verification failed: {path}",
    "applications.manager.notice.packageImported": "App package imported.",
    "applications.manager.notice.installedCleanupFailed":
      "App installed, but failed to clear the local operation ID. Do not install it again.",
    "applications.manager.notice.addedNoAccess":
      "App added. No new data access has been granted yet.",
    "applications.manager.notice.addedRefreshFailed":
      "App added, but failed to refresh the catalog. No new data access has been granted yet.",
    "applications.manager.error.originalRequestChanged":
      "Original request has changed.",
    "applications.manager.notice.forgotRetryRecord":
      "Discarded the local retry record. No connections were revoked.",
    "applications.manager.notice.forgetRetryFailed":
      "Failed to clear the local record. No connection was revoked or created.",
    "applications.manager.title": "Manage apps",
    "applications.manager.closeAria": "Close app manager",
    "applications.manager.modesAria": "App management sections",
    "applications.manager.modeRegistered": "Connected apps",
    "applications.manager.modeAdd": "Add app",
    "applications.manager.uncertainAria": "Original connection request",
    "applications.manager.uncertainTitle": "Connection outcome needs verification",
    "applications.manager.field.app": "App",
    "applications.manager.field.version": "Version",
    "applications.manager.field.definitionHash": "Definition hash",
    "applications.manager.field.serviceId": "Service ID",
    "applications.manager.field.dataAuthority": "Data authority",
    "applications.manager.field.connectionId": "Connection ID",
    "applications.manager.field.originalGrantRevision":
      "Original grant revision",
    "applications.manager.field.unspecified": "Unspecified",
    "applications.manager.field.originalConnectionRevision":
      "Original connection revision",
    "applications.manager.uncertainHint":
      "Retrying submits the full original request. If it was never submitted, a connection may still be created.",
    "applications.manager.retryOriginal": "Retry original request",
    "applications.manager.stopRetrying": "Stop retrying",
    "applications.manager.forgetGroupAria": "Confirm discarding local retry",
    "applications.manager.forgetWarning":
      "The original request may have already been submitted. Discarding the local retry record will not revoke an existing connection, and creating another may result in a duplicate.",
    "applications.manager.keepOriginalRecord": "Keep original record",
    "applications.manager.confirmForgetRetry": "Discard local retry",
    "applications.manager.registeredAria": "Connected apps",
    "applications.manager.emptyTitle": "No apps connected yet",
    "applications.manager.emptyDescription":
      "Install from a file or register an existing app to manage data access permissions here.",
    "applications.manager.chooseAddMethod": "Choose how to add",
    "applications.manager.searchLabel": "Find connected apps",
    "applications.manager.searchPlaceholder": "Name, ID, or version",
    "applications.manager.noMatches": "No matching apps",
    "applications.manager.detailAria": "App details",
    "applications.manager.dataAccessTitle": "Data access",
    "applications.manager.disableDataAccess": "Disable data access",
    "applications.manager.enableDataAccess": "Allow data access",
    "applications.manager.dataAccessHint":
      "Only permits these capabilities within your authorized scope; does not change how tasks are approved.",
    "applications.manager.connectionsTitle": "Data connections",
    "applications.manager.connectionLabel": "Connection",
    "applications.manager.disableConnection": "Disable connection",
    "applications.manager.enableConnection": "Enable connection",
    "applications.manager.noConnections": "No connections yet",
    "applications.manager.createConnection": "Create connection",
    "applications.manager.error.invalidConnectionId":
      "Invalid connection ID. No connection request was sent.",
    "applications.manager.dataAuthorityIdLabel": "Data authority ID",
    "applications.manager.createConnectionNeedAccess":
      "Enable \"Allow data access\" above before creating a connection.",
    "applications.manager.createConnectionHint":
      "Use the public identifiers provided by the service. Endpoints and credentials must be preconfigured by the host.",
    "applications.manager.viewRetryRecord": "View retry record",
    "applications.manager.confirmUninstallAria": "Confirm uninstall cognitive app",
    "applications.manager.uninstallHint":
      "Remove this app version from this workspace.",
    "applications.manager.readingDefinition": "Reading definition…",
    "applications.manager.readDefinitionFailed":
      "Failed to read this app's definition.",
    "applications.manager.selectToReadDefinition":
      "Select this app to load its definition",
    "applications.manager.retryRead": "Retry reading",
    "applications.manager.selectAppPlaceholder":
      "Select an app to view its capabilities and data access",
    "applications.manager.addFromFiles": "Install from files",
    "applications.manager.addFromPackage": "Import app package",
    "applications.manager.addByRegister": "Register installed app",
    "applications.manager.reselectPackage": "Choose another package…",
    "applications.manager.selectPackage": "Choose app package…",
    "applications.manager.noFileSelected": "No file selected",
    "applications.manager.packageSummary": "{count} assets · ~{sizeKb} KB",
    "applications.manager.sensitiveCapConfirm":
      "This app can manage shared members or channel bindings. Once granted, only your foreground actions are permitted—background tasks and agents are not automatically authorized.",
    "applications.manager.definitionJsonLabel": "App definition JSON",
    "applications.manager.reselectFile": "Choose another file…",
    "applications.manager.selectJsonFile": "Choose JSON file…",
    "applications.manager.uiManifestJsonLabel": "UI manifest JSON",
    "applications.manager.filesExecutableHint":
      "This app contains executable UI code. Installation saves only the exact version you select.",
    "applications.manager.appIdLabel": "App ID",
    "applications.manager.definitionSha256Label": "Definition SHA-256",
    "applications.manager.registerHint":
      "Use the explicitly delivered app ID, version, and full definition hash without reading external UI bytes.",
    "applications.manager.configurePermissions":
      "Configure permissions & connections",
    "applications.manager.addAnotherApp": "Add another app",
    "applications.manager.adding": "Adding…",
    "applications.manager.registerApp": "Register app",
    "applications.manager.installApp": "Install app",
    "applications.manager.capabilitiesAria": "App capabilities",
    "applications.manager.hasStandaloneUi": "Includes standalone view",
    "applications.manager.noStandaloneUi": "No standalone view",
    "applications.manager.harnessInfo": " · Harness {id} {version}",
    "applications.manager.harnessDefault": " · Uses default harness",
  },
});
