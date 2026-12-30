export const collaboratorsZh = {
    // Common actions & labels
    "collaborators.action.addPartner": "添加伙伴",
    "collaborators.action.cancel": "取消",
    "collaborators.action.close": "关闭",
    "collaborators.action.closeDialog": "关闭弹窗",
    "collaborators.action.connect": "连接",
    "collaborators.action.connecting": "连接中…",
    "collaborators.action.copy": "复制",
    "collaborators.action.copied": "已复制",
    "collaborators.action.done": "完成",
    "collaborators.action.refresh": "刷新",
    "collaborators.action.retry": "重试",
    "collaborators.action.save": "保存",
    "collaborators.action.saving": "保存中…",
    "collaborators.action.reset": "还原",

    // Sidebar
    "collaborators.sidebar.ariaLabel": "伙伴对话",
    "collaborators.sidebar.discoverToolOne": "发现 {count} 个本机工具",
    "collaborators.sidebar.discoverTools": "发现 {count} 个本机工具",

    // Hook errors
    "collaborators.error.loadList": "加载伙伴失败。",
    "collaborators.error.loadFailed": "加载失败，请稍后重试。",
    "collaborators.error.saveFailed": "保存失败，请稍后重试。",
    "collaborators.error.nameRequired": "请输入名称。",
    "collaborators.error.scopeRequired": "请至少选择一项操作权限。",
    "collaborators.error.projectRequired": "请至少选择一个项目。",
    "collaborators.error.tokenNameRequired": "请输入令牌名称。",
    "collaborators.error.tokenScopeRequired": "请至少选择一项权限。",
    "collaborators.error.assignFailed": "指派失败，请稍后重试。",
    "collaborators.error.updateStatusFailed": "更新状态失败。",
    "collaborators.error.addFailed": "添加失败，请稍后重试。",
    "collaborators.error.createTokenFailed": "生成令牌失败。",
    "collaborators.error.removeFailed": "移除失败，请稍后重试。",
    "collaborators.error.revokeFailed": "吊销失败，请稍后重试。",
    "collaborators.error.connectToolFailed": "接入 {name} 失败。",
    "collaborators.error.bindToolFailed": "连接 {name} 失败。",
    "collaborators.error.disconnectToolFailed": "断开 {name} 失败。",

    // Mentions
    "collaborators.mentions.externalPartner": "外部伙伴",
    "collaborators.mentions.morphzSubtitle": "本机智能体 · 仅在此对话协作",
    "collaborators.mentions.currentPartner": "当前伙伴",

    // Helpers: assignee & scopes & access labels
    "collaborators.assignee.revoked": "已撤销协作者",
    "collaborators.scope.tasksRead": "查看事项",
    "collaborators.scope.tasksComment": "评论事项",
    "collaborators.scope.tasksDeliver": "交付事项",
    "collaborators.scope.tasksWrite": "编辑事项",
    "collaborators.scope.docsRead": "查看资料",
    "collaborators.scope.docsWrite": "编辑资料",
    "collaborators.scope.chatSend": "发送消息",
    "collaborators.scope.chatRead": "查看对话",
    "collaborators.scope.projectsRead": "查看项目",
    "collaborators.scope.tasksAdmin": "验收事项",
    "collaborators.scope.collaboratorsAdmin": "管理伙伴",
    "collaborators.scope.tokensAdmin": "管理令牌",

    "collaborators.access.unfiledTask.assigned": "仅指派的事项",
    "collaborators.access.unfiledTask.all": "全部未归类事项",
    "collaborators.access.unfiledTask.none": "不开放",
    "collaborators.access.unfiledDoc.linked": "仅事项关联资料",
    "collaborators.access.unfiledDoc.read": "只读未归类资料",
    "collaborators.access.unfiledDoc.write": "读写未归类资料",
    "collaborators.access.unfiledDoc.none": "不开放",
    "collaborators.access.project.none": "不开放",
    "collaborators.access.project.selected": "指定项目",
    "collaborators.access.project.all": "全部项目",
    "collaborators.access.context.shared": "共享主记忆",
    "collaborators.access.context.isolated": "独立记忆",

    "collaborators.summary.assignedTasks": "指派事项",
    "collaborators.summary.allUnfiledTasks": "全部未归类事项",
    "collaborators.summary.allProjects": "全部项目",
    "collaborators.summary.selectedProjectOne": "{count} 个项目",
    "collaborators.summary.selectedProjects": "{count} 个项目",
    "collaborators.summary.docsWrite": "读写资料",
    "collaborators.summary.docsRead": "只读资料",
    "collaborators.summary.docsLinked": "关联资料",
    "collaborators.summary.isolatedMemory": "独立记忆",
    "collaborators.summary.chatOnly": "仅对话",

    // Helpers: presets
    "collaborators.preset.fullCollab.title": "自由协作",
    "collaborators.preset.fullCollab.badge": "推荐",
    "collaborators.preset.fullCollab.description":
      "查看所有项目、主动创建和跟进事项与资料，在共享上下文中自由协同。",
    "collaborators.preset.focused.title": "专注执行",
    "collaborators.preset.focused.description":
      "只查看指派事项与关联资料，在专属对话中沟通并交付。",
    "collaborators.preset.projectPartner.title": "项目搭档",
    "collaborators.preset.projectPartner.description":
      "读写指定项目中的事项与资料，深度协同推进。",
    "collaborators.preset.readonlyAdvisor.title": "只读顾问",
    "collaborators.preset.readonlyAdvisor.description":
      "查看资料与事项并参与讨论，不修改任何内容。",

    // Helpers: onboarding prompts
    "collaborators.prompt.mcpEnvRemote":
      "环境变量 MORPHZ_URL=\"{remoteOrigin}\" 和 MORPHZ_TOKEN=\"{token}\"",
    "collaborators.prompt.mcpEnvLocal": "环境变量 MORPHZ_TOKEN=\"{token}\"",
    "collaborators.prompt.agentOnboarding":
      "请将你自己接入我的 Morphz 工作空间，作为协作者「{partnerName}」与我的 Morphz 协作。\n\n接入方式二选一即可，优先配置 MCP：\n1. MCP 服务配置：在你的 MCP 配置中添加 morphz 服务，命令为 morphz，参数为 [\"mcp\"]，{mcpEnv}。\n2. 命令行登录：如果你支持直接执行终端命令，运行：\n{cliLogin}\n\n接入完成后，请立即做两件事确认连通：\n1. 调用 morphz_whoami 或运行 morphz whoami 确认当前身份。\n2. 调用 morphz_tasks_list 查看指派给你的事项，并用 morphz_chat_send 向 Morphz 打个招呼。",
    "collaborators.prompt.antigravityBridgeEnable":
      "请帮我在 Antigravity 启用已安装的 Morphz Bridge Sidecar，使 Morphz 可以直接把协作消息发入 Antigravity 桌面端会话：\n\n1. 检查 ~/.gemini/config/sidecars/morphz-bridge/sidecar.json 是否存在；如果不存在，请提醒我先在 Morphz「协作」页面对 Antigravity 点击「接入」或「同步配置」。\n2. 获取我当前 Antigravity 项目的 ANTIGRAVITY_PROJECT_ID；若当前会话未关联项目，请先询问我想绑定到哪个项目。\n3. 读取 ~/.gemini/config/config.json，保留其中所有现有配置不变，仅在 sidecars 字段下合并启用：\n   \"morphz-bridge\": { \"enabled\": true, \"projectId\": \"<ANTIGRAVITY_PROJECT_ID>\" }\n4. 修改保存后告诉我需要重启一次 Antigravity App 以启动 Morphz Bridge，重启完成后回到 Morphz 即可看到「桌面端已桥接」状态。",

    // Conversation view
    "collaborators.chat.permission.default": "默认权限",
    "collaborators.chat.permission.readonly": "只读分析",
    "collaborators.chat.permission.workspaceWrite": "工作区读写",
    "collaborators.chat.permission.fullAccess": "完全访问",
    "collaborators.chat.invocationCancelledNotice": "已取消调用",
    "collaborators.chat.invocationCancelFailedNotice": "取消调用失败",
    "collaborators.chat.loadHistoryError": "交流记录读取失败，请稍后重试。",
    "collaborators.chat.time.justNow": "刚刚",
    "collaborators.chat.time.minutesAgo": "{count} 分钟前",
    "collaborators.chat.time.hoursAgo": "{count} 小时前",
    "collaborators.chat.session.new": "新建会话",
    "collaborators.chat.session.newDetail": "开启一段新的独立上下文",
    "collaborators.chat.session.triggerLabel": "目标会话 · {label}",
    "collaborators.chat.session.menuLabel": "选择目标会话",
    "collaborators.chat.session.headLabel": "目标会话",
    "collaborators.chat.session.refresh": "刷新会话列表",
    "collaborators.chat.dir.defaultLabel": "工作目录",
    "collaborators.chat.dir.triggerLabel": "工作目录 · {label}",
    "collaborators.chat.dir.menuLabel": "选择工作目录",
    "collaborators.chat.dir.empty": "暂无已授权工作目录",
    "collaborators.chat.dir.emptyDetail": "请先在项目或伙伴设置中授权目录",
    "collaborators.chat.connection.uiBridge": "桌面端已桥接",
    "collaborators.chat.connection.cliOnly": "命令行模式",
    "collaborators.chat.connection.desktopNotReady": "桌面端未就绪",
    "collaborators.chat.connection.cliMissing": "未检测到命令行",
    "collaborators.chat.connection.checking": "正在检查连接",
    "collaborators.chat.permission.triggerLabel":
      "执行权限 · {permission} · {connection}",
    "collaborators.chat.permission.menuLabel": "执行权限与连接状态",
    "collaborators.chat.permission.headLabel": "执行与连接",
    "collaborators.chat.bridge.copyPrompt": "复制反重力启用提示词",
    "collaborators.chat.bridge.copyPromptDetail":
      "粘贴给 Antigravity 即可启用桌面端桥接",
    "collaborators.chat.bridge.copyPromptNotice":
      "已复制启用提示词，直接粘贴给 Antigravity 即可自动完成配置",
    "collaborators.chat.bridge.copyPromptError":
      "复制失败，请前往伙伴设置页重试",
    "collaborators.chat.forwardBlock": "参考 {agentName} 的意见：\n{text}",
    "collaborators.chat.forwardNotice": "已填入输入框，确认后即可发送",
    "collaborators.chat.forwardLabel": "转给 {name}",
    "collaborators.chat.error.noTargets":
      "当前暂无法直接发消息，可输入 @{agentName} 在此对话协作，或前往设置开启主动调用。",
    "collaborators.chat.error.runtimeOffline":
      "尚未连接本机智能体运行服务，暂无法 @Morphz。",
    "collaborators.chat.error.missingCwdSelf": "请先在左下角选择工作目录。",
    "collaborators.chat.error.missingCwdOther":
      "请先在右下角或伙伴设置中为 {name} 配置工作目录。",
    "collaborators.chat.error.defaultTarget": "目标对象",
    "collaborators.chat.error.sendFailed": "发送失败",
    "collaborators.chat.error.failureItem": "{name}：{reason}",
    "collaborators.chat.error.failureJoin": "；",
    "collaborators.chat.route.meTo": "我 → {name}",
    "collaborators.chat.route.multi": "同时发给 {names}",
    "collaborators.chat.route.single": "发给 {name}",
    "collaborators.chat.badge.resumed": "续聊",
    "collaborators.chat.badge.sending": "发送中",
    "collaborators.chat.badge.dispatched": "已送达 · 执行中",
    "collaborators.chat.badge.running": "执行中",
    "collaborators.chat.badge.failed": "失败",
    "collaborators.chat.badge.cancelled": "已取消",
    "collaborators.chat.invocation.runningText": "正在执行中…",
    "collaborators.chat.invocation.cancelling": "取消中…",
    "collaborators.chat.invocation.cancel": "取消",
    "collaborators.chat.invocation.completedEmpty": "已完成，无文本输出。",
    "collaborators.chat.invocation.cancelledFallback": "调用已取消。",
    "collaborators.chat.invocation.failedFallback": "执行未完成。",
    "collaborators.chat.placeholder.direct":
      "向 {name} 发消息，输入 @ 可呼叫 {agentName} 或其他伙伴…",
    "collaborators.chat.placeholder.passive":
      "输入 @{agentName} 或其他伙伴发起协作…",
    "collaborators.chat.loading": "正在读取交流记录…",
    "collaborators.chat.empty.title": "还没有交流记录",
    "collaborators.chat.empty.directDesc":
      "可在下方直接向 {name} 发消息，或输入 @ 呼叫 {agentName} 及其他伙伴协同。",
    "collaborators.chat.empty.passiveComposerDesc":
      "输入 @{agentName} 可在此与本机智能体协作；前往设置开启主动调用后可直接向 {name} 发消息。",
    "collaborators.chat.empty.passiveDesc":
      "{name} 接入后发送的消息和 {agentName} 的回复会实时显示在这里。",
    "collaborators.chat.mention.listboxAria": "选择对话对象",
    "collaborators.chat.composer.formAria": "向 {name} 发消息",
    "collaborators.chat.composer.textareaAria": "输入发送给 {name} 的消息",
    "collaborators.chat.composer.passiveOutboundDisabled":
      "未开启主动调用 · 可输入 @{agentName} 协同",
    "collaborators.chat.composer.passiveInboundOnly":
      "仅支持对方连入 · 可输入 @{agentName} 协同",
    "collaborators.chat.composer.openSettings": "前往设置",
    "collaborators.chat.composer.sending": "正在发送",
    "collaborators.chat.composer.sendAria": "发送消息",
    "collaborators.chat.composer.sendTitle": "发送",
    "collaborators.chat.hint.outboundDisabled":
      "已关闭主动调用，暂无法从此对话直接发消息。",
    "collaborators.chat.hint.noDriver":
      "未配置主动调用驱动，当前仅支持对方连入 Morphz。",
    "collaborators.chat.hint.enableInSettings": "前往设置开启",

    // Workspace: execution & outbound options
    "collaborators.taskStatus.planned": "待处理",
    "collaborators.taskStatus.active": "进行中",
    "collaborators.taskStatus.waiting": "等待中",
    "collaborators.taskStatus.completed": "已完成",
    "collaborators.taskStatus.cancelled": "已取消",
    "collaborators.taskStatus.awaitingReview": "待验收",

    "collaborators.outbound.driver.none": "未启用，仅支持对方连入",
    "collaborators.outbound.driver.custom": "外部适配器（custom）",
    "collaborators.outbound.policy.inherit": "继承 Morphz 当前会话权限",
    "collaborators.outbound.policy.readonly": "仅限只读分析",
    "collaborators.outbound.policy.workspaceWrite": "允许修改工作区代码",

    // Workspace: date / relative time
    "collaborators.token.neverExpires": "永不过期",
    "collaborators.token.expiresAt": "{date} 到期",
    "collaborators.token.defaultPersonalName": "个人令牌",
    "collaborators.status.notConnectedYet": "尚未连接",
    "collaborators.status.activeJustNow": "刚刚活跃",
    "collaborators.status.paused": "已暂停",
    "collaborators.status.connected": "已连接",

    // Workspace: notices
    "collaborators.notice.presetSwitched": "已切换为{title}",
    "collaborators.notice.connectedTool": "已接入 {name}，配置已写入 {path}",
    "collaborators.notice.resyncedTool":
      "已重新同步 {name}，沿用现有令牌，配置已写入 {path}",
    "collaborators.notice.boundTool": "已连接 {name}，配置已写入 {path}",
    "collaborators.notice.disconnectedTool": "已断开 {name}",
    "collaborators.notice.assigned": "已指派给 {name}",
    "collaborators.notice.permissionsSaved": "权限已保存",
    "collaborators.notice.resumed": "已恢复 {name}",
    "collaborators.notice.paused": "已暂停 {name}",
    "collaborators.notice.removed": "已移除 {name}",
    "collaborators.notice.revoked": "已吊销 {name}",
    "collaborators.notice.copiedBridgePrompt": "已复制反重力启用提示词",
    "collaborators.notice.copiedToken": "已复制令牌",
    "collaborators.notice.copiedPrompt": "已复制提示词",

    // Workspace: toolbar & shell
    "collaborators.workspace.ariaLabel": "协作",
    "collaborators.workspace.loading": "正在加载…",
    "collaborators.toolbar.tabsAria": "伙伴视图",
    "collaborators.toolbar.tabChat": "对话",
    "collaborators.toolbar.tabTasks": "事项",
    "collaborators.toolbar.tabSettings": "设置",
    "collaborators.toolbar.partnerCountOne": "{count} 位伙伴",
    "collaborators.toolbar.partnerCount": "{count} 位伙伴",
    "collaborators.toolbar.discoverHintOne": "· 发现 {count} 个可接入工具",
    "collaborators.toolbar.discoverHint": "· 发现 {count} 个可接入工具",
    "collaborators.toolbar.personalTokens": "个人令牌",

    // Workspace: welcome & overview
    "collaborators.welcome.title": "连接智能体与伙伴",
    "collaborators.welcome.description":
      "每个接入的智能体都拥有独立身份与专属对话，只在你允许的范围内协作。",
    "collaborators.welcome.toolsAria": "本机发现的工具",
    "collaborators.welcome.connecting": "接入中…",
    "collaborators.welcome.connect": "接入",
    "collaborators.welcome.addManually": "手动添加智能体",
    "collaborators.empty.title": "添加第一位伙伴",
    "collaborators.empty.description":
      "为智能体伙伴建立独立身份，指派事项并实时查看它与 Morphz 的协作过程。",

    "collaborators.banner.connectedTitle": "已接入 {name}",
    "collaborators.banner.configWrittenPrefix": "配置已写入 ",
    "collaborators.banner.configWrittenSuffix":
      "，在 {name} 中新开会话即可开始协作。",
    "collaborators.banner.antigravitySidecarNote":
      " 已同步写入 Morphz Bridge 扩展文件，在 Antigravity 设置中启用 Sidecars 后可直连桌面端会话。",
    "collaborators.banner.copiedBridgePrompt": "已复制启用提示词",
    "collaborators.banner.copyBridgePrompt": "复制启用桥接提示词",
    "collaborators.banner.copyToken": "复制令牌",
    "collaborators.banner.dismiss": "知道了",

    "collaborators.overview.partners": "伙伴",
    "collaborators.overview.openChat": "进入对话 →",
    "collaborators.overview.discovery": "本机发现",
    "collaborators.overview.syncing": "同步中…",
    "collaborators.overview.syncConfig": "同步配置",

    // Workspace: tasks tab
    "collaborators.tasks.heading": "指派的事项",
    "collaborators.tasks.newAssign": "新建指派",
    "collaborators.tasks.viewAll": "查看全部",
    "collaborators.tasks.assignPlaceholder": "给 {name} 指派一项事项…",
    "collaborators.tasks.projectAria": "所属项目",
    "collaborators.tasks.unfiled": "未归类",
    "collaborators.tasks.projectFallback": "项目",
    "collaborators.tasks.assigning": "指派中…",
    "collaborators.tasks.assign": "指派",
    "collaborators.tasks.loading": "正在加载事项…",
    "collaborators.tasks.empty": "还没有指派给 {name} 的事项。",
    "collaborators.tasks.assignAction": "指派事项",

    // Workspace: settings tab
    "collaborators.settings.presets": "权限预设",
    "collaborators.settings.allowedProjects": "开放的项目",
    "collaborators.settings.noProjectsForEdit":
      "还没有可用项目，创建项目后可在此选择。",
    "collaborators.settings.noProjects": "还没有可用项目。",
    "collaborators.settings.advanced": "高级设置",
    "collaborators.settings.customBadge": "自定义",
    "collaborators.settings.field.name": "名称",
    "collaborators.settings.field.role": "角色",
    "collaborators.settings.field.rolePlaceholder": "例如：开发、评审、设计",
    "collaborators.settings.field.namePlaceholder":
      "例如：Codex、Claude Code",
    "collaborators.settings.field.unfiledTask": "未归类事项",
    "collaborators.settings.field.unfiledDoc": "未归类资料",
    "collaborators.settings.field.projectAccess": "项目范围",
    "collaborators.settings.field.contextSharing": "记忆共享",
    "collaborators.settings.field.scopes": "操作权限",

    "collaborators.settings.outbound": "主动调用",
    "collaborators.settings.outbound.driver": "调用驱动",
    "collaborators.settings.outbound.permissionPolicy": "调用权限上限",
    "collaborators.settings.outbound.defaultCwd": "默认工作目录",
    "collaborators.settings.outbound.defaultCwdPlaceholder":
      "留空则默认使用 Morphz 当前会话授权目录",
    "collaborators.settings.outbound.enable": "允许 Morphz 主动调用",
    "collaborators.settings.outbound.allowBackground": "允许后台任务自动调用",
    "collaborators.settings.outbound.wakeupOnComplete":
      "异步完成后自动唤醒智能体",

    "collaborators.settings.localTools": "本机工具",
    "collaborators.settings.localToolsHint": "自动写入配置，不影响其他已有设置",
    "collaborators.settings.toolBoundOther": "已连接其他伙伴",
    "collaborators.settings.toolDisconnected": "未连接",
    "collaborators.settings.toolResync": "重新同步",
    "collaborators.settings.toolDisconnecting": "断开中…",
    "collaborators.settings.toolDisconnect": "断开",

    "collaborators.settings.tokens": "访问令牌",
    "collaborators.settings.newToken": "新建令牌",
    "collaborators.settings.noTokens": "还没有访问令牌。",
    "collaborators.token.status.active": "有效",
    "collaborators.token.status.expired": "已过期",
    "collaborators.token.status.revoked": "已吊销",
    "collaborators.token.confirmRevoke": "确认吊销",
    "collaborators.token.revoke": "吊销",

    "collaborators.settings.manualSetup": "手动配置",
    "collaborators.snippet.cliLogin": "命令行登录",
    "collaborators.snippet.mcpConfig": "MCP 配置",

    "collaborators.settings.lifecycle": "伙伴状态",
    "collaborators.settings.lifecycleHint":
      "暂停后将暂时无法接入；移除后关联令牌立即失效。",
    "collaborators.settings.pause": "暂停",
    "collaborators.settings.resume": "恢复",
    "collaborators.settings.confirmRemove": "确认移除",
    "collaborators.settings.removePartner": "移除伙伴",

    // Dialogs
    "collaborators.dialog.create.expiryLabel": "令牌有效期",
    "collaborators.dialog.create.submitting": "添加中…",
    "collaborators.dialog.create.submit": "添加",
    "collaborators.dialog.expiry.days": "{count} 天",

    "collaborators.pat.title": "个人令牌",
    "collaborators.pat.description":
      "以你本人的身份在命令行或外部工具中访问 Morphz，拥有完整权限。接入其他智能体时，建议在主界面单独添加伙伴。",
    "collaborators.pat.listHeading": "令牌列表",
    "collaborators.pat.empty": "还没有个人令牌。",

    "collaborators.dialog.token.titleForPartner": "为 {name} 新建令牌",
    "collaborators.dialog.token.titlePersonal": "新建个人令牌",
    "collaborators.dialog.token.expiryLabel": "有效期",
    "collaborators.dialog.token.scopesLabel": "权限",
    "collaborators.dialog.token.submitting": "生成中…",
    "collaborators.dialog.token.submit": "生成",

    "collaborators.secret.titleAdded": "已添加 {name}",
    "collaborators.secret.subtitleWriteFailed":
      "未能自动写入 {name} 配置，可复制下方提示词或展开高级选项完成接入。",
    "collaborators.secret.titleManualBind": "已生成令牌，请手动接入 {name}",
    "collaborators.secret.titleMintedForPartner": "为 {name} 生成了新令牌",
    "collaborators.secret.titleMintedPersonal": "已生成个人令牌",
    "collaborators.secret.warning":
      "令牌仅显示一次，关闭后将无法再次查看，请妥善保存。",
    "collaborators.secret.promptHeading": "发给智能体的提示词",
    "collaborators.secret.copyPrompt": "复制提示词",
    "collaborators.secret.advancedOptions": "高级选项",
  } as const;
