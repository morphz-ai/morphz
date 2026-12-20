export const common_bZh = {
    // Shared
    "common_b.noProject": "无项目",
    "common_b.cancel": "取消",
    "common_b.create": "创建",
    "common_b.saving": "保存中…",
    "common_b.requestFailed": "请求失败",
    "common_b.paused": "已暂停",
    "common_b.completed": "已完成",
    "common_b.needsAttention": "需要处理",
    "common_b.statusPendingCheck": "状态待核对",

    // CreateDialog.tsx
    "common_b.create.draftSaveFailed": "草稿未能保存，请保留当前页面。\n",
    "common_b.create.failed": "创建失败。",
    "common_b.create.draftSavedCount": "草稿已暂存 · {count} 字",
    "common_b.create.localDraft": "本地草稿",
    "common_b.create.documentTitleAttr": "创建文档 · ⌘Enter / Ctrl+Enter",
    "common_b.create.editorAriaLabel": "新建文档编辑区",
    "common_b.create.projectTitleAttr": "归属项目：{title}",
    "common_b.create.projectSelectAriaLabel": "文档归属项目",
    "common_b.create.objectTitleAriaLabel": "新对象标题",
    "common_b.create.untitledDocument": "无标题文档",
    "common_b.create.documentBodyAriaLabel": "新文档正文",
    "common_b.create.newProject": "新建项目",
    "common_b.create.closeDialogAriaLabel": "关闭新建窗口",
    "common_b.create.projectNameLabel": "项目名称",
    "common_b.create.projectNamePlaceholder": "输入项目名称",

    // hosted-website-navigation.ts
    "common_b.hostedNav.logoutFailed": "退出登录失败，请稍后重试。",

    // live-dictation.ts
    "common_b.dictation.interrupted": "语音识别中断，已识别文字保留。",
    "common_b.dictation.cancelled": "听写已取消，已识别文字保留。",
    "common_b.dictation.timeout": "语音连接超时，已识别文字保留；请检查网络后重新开始。",
    "common_b.dictation.connectionLost": "语音连接中断，已识别文字保留。",
    "common_b.dictation.backpressure": "语音网络传输跟不上，已停止听写；已识别文字保留。",

    // local-preferences.ts
    "common_b.localPrefs.retryModified": "本机重试记录已被另一操作修改，未清理该记录。",
    "common_b.localPrefs.persistOwnerFailed": "无法保存本窗口的安装重试标识，请恢复本机存储后重试。",

    // platform-client.ts
    "common_b.platform.duplicatePageItem": "目录分页重复返回同一对象，请重试。",
    "common_b.platform.directoryLimitExceeded": "目录超出当前界面的加载范围，请使用筛选或分页入口。",
    "common_b.platform.tooManyContentRefs": "单次读取的内容引用过多，请缩小范围。",
    "common_b.platform.ambiguousAppObject": "同名应用对象来自多个实例，无法确定原件。",
    "common_b.platform.tooManyAppObjectRefs": "应用对象引用过多，请缩小读取范围。",
    "common_b.platform.connectionFailed": "暂时无法连接，请重试。",

    // platform-workspace-view.ts
    "common_b.workspaceView.accessChangedScript": "访问状态已变化，请重试读取剧本。",
    "common_b.workspaceView.contentRefMismatch": "引用内容与应用原件不一致，请重试。",
    "common_b.workspaceView.bookRefMismatch": "引用书籍与阅读器原件不一致，请重试。",
    "common_b.workspaceView.scriptUnavailable": "剧本原件当前不可用，请稍后重试。",
    "common_b.workspaceView.scriptRevisionInvalid": "剧本目录版本无效，请重试。",
    "common_b.workspaceView.historyUnavailable": "对话历史暂时无法读取；已保留现有消息，请恢复连接后重试。",
    "common_b.workspaceView.defaultName": "我的工作空间",
    "common_b.workspaceView.taskOriginalMismatch": "事项目录与原件版本不一致，请重试。",
    "common_b.workspaceView.taskRevisionMismatch": "事项目录与当前版本不一致，请重试。",
    "common_b.workspaceView.bookCatalogMismatch": "书籍目录与阅读器原件不一致，请重试。",
    "common_b.workspaceView.contentCatalogMismatch": "内容目录与应用原件不一致，请重试。",
    "common_b.workspaceView.contentCreationMismatch": "内容创建信息与应用原件不一致，请重试。",

    // profile-autosave.ts
    "common_b.profileAutosave.unconfirmed": "保存结果未确认，请重试。",
    "common_b.profileAutosave.saveFailed": "设定暂时无法保存，请重试。",
    "common_b.profileAutosave.cannotDiscardPending": "上次保存尚未确认，请先重试；不能丢弃未确认的操作。",
    "common_b.profileAutosave.reloadBeforeResolve": "请先重新读取设定，再处理冲突。",
    "common_b.profileAutosave.identityChanged": "身份已切换，旧设定操作已取消。",
    "common_b.profileAutosave.conflict": "设定已在别处更改，请重新读取或确认覆盖。",
    "common_b.profileAutosave.notLoaded": "设定尚未读取，请重新连接后重试。",
    "common_b.profileAutosave.readOnly": "当前身份不能修改这份设定。",

    // read-aloud.ts
    "common_b.readAloud.playFailed": "播放失败，当前位置已保留，可重试。",
    "common_b.readAloud.failed": "朗读失败，当前位置已保留。",

    // reader-dom.ts
    "common_b.readerDom.mismatch": "页面文字与存储原文不一致，选文尚未提交；请重新打开这份读物。",
    "common_b.readerDom.selectionTooLong": "请一次选择不超过 8000 字。",

    // resource-actions.tsx
    "common_b.resource.content": "资料",
    "common_b.resource.task": "事项",
    "common_b.resource.project": "项目",
    "common_b.resource.conversation": "对话",
    "common_b.resource.backToSource": "回到原消息",
    "common_b.resource.backToSourceTitle": "定位到最初提出需求的消息",
    "common_b.resource.copyContentId": "复制资料 ID",
    "common_b.resource.copyVersionLink": "复制此版本链接",
    "common_b.resource.copyLink": "复制链接",
    "common_b.resource.contentId": "资料 ID",
    "common_b.resource.versionLink": "此版本链接",
    "common_b.resource.linkName": "{name}链接",
    "common_b.resource.copyLinkTitle": "{label} · 仅有权限的人可打开",
    "common_b.resource.copied": "已复制{name}",
    "common_b.resource.copyFailed": "{name}复制失败，请重试。",

    // resource-links.ts
    "common_b.resourceLink.openFailed": "链接未打开，请重试。",

    // script-editor-reader.ts
    "common_b.scriptEditor.sourceChanged": "剧本引用来源已变化，请重新核对原件。",
    "common_b.scriptEditor.catalogChanged": "剧本目录与原件已变化，请重新打开。",
    "common_b.scriptEditor.panelChanged": "剧本已变化，请重新读取这个面板。",
    "common_b.scriptEditor.pageCountChanged": "剧本分页计数已变化，请重试。",
    "common_b.scriptEditor.pageStalled": "剧本分页未向前推进，请重试。",
    "common_b.scriptEditor.panelIncomplete": "剧本面板尚未完整读取，请重试。",

    // session-evaluation-editor.ts
    "common_b.sessionEval.unconfirmed": "模型设置未确认。",
    "common_b.sessionEval.reloadFirst": "请先重新读取当前会话的模型设置。",
    "common_b.sessionEval.changed": "会话模型已变化，请重新读取后再选择；未覆盖新的设置。",
    "common_b.sessionEval.readFailed": "{error} 请重新读取；原输入草稿已保留。",
    "common_b.sessionEval.readOnly": "当前会话的模型设置只读。",
    "common_b.sessionEval.receiptMismatch": "模型设置回执不匹配，保存结果未确认。",
    "common_b.sessionEval.rejected": "{error} 请调整模型或推理强度；原输入草稿已保留。",
    "common_b.sessionEval.saveFailed": "{error} 请重新读取，不要重复发送；原输入草稿已保留。",

    // sidebar-navigation-model.ts
    "common_b.sidebarNav.addCollaborator": "添加伙伴",
    "common_b.sidebarNav.addCodeProject": "添加项目",

    // speech-capture.ts
    "common_b.speechCapture.micUnauthorized": "麦克风未授权，请在系统设置中允许后再试。",
    "common_b.speechCapture.sampleRateUnsupported": "当前音频设备无法建立语音采样通道。",
    "common_b.speechCapture.interrupted": "语音采集中断，已识别文字保留，请重新开始。",
    "common_b.speechCapture.micDisconnected": "麦克风已断开，已识别文字保留。",
    "common_b.speechCapture.tailTimeout": "语音尾段处理超时，已识别文字保留。",

    // speech-queue.ts
    "common_b.speechQueue.failed": "语音识别失败，待处理语音仍保留，可重试。",

    // startup-preload.ts
    "common_b.startup.sessionExpired": "登录状态已失效，请重新登录。",
    "common_b.startup.requestFailed": "请求失败。",
    "common_b.startup.waking": "云端工作空间正在唤醒中，请稍候…",

    // subject-schedules-model.ts
    "common_b.schedule.timePendingCheck": "时间待核对",
    "common_b.schedule.everyHours": "每 {count} 小时",
    "common_b.schedule.everyMinutes": "每 {count} 分钟",
    "common_b.schedule.everySeconds": "每 {count} 秒",
    "common_b.schedule.cancelled": "已取消",
    "common_b.schedule.dispatched": "已触发",
    "common_b.schedule.waitingDependency": "等待前置工作",
    "common_b.schedule.waitingTrigger": "等待触发",

    // subject-sidebar-model.ts
    "common_b.sidebarStatus.cannotRead": "暂无法读取工作状态",
    "common_b.sidebarStatus.approvalAndWorking": "有操作等待你的批准，其他工作仍在进行",
    "common_b.sidebarStatus.approvalWaiting": "有操作等待你的批准",
    "common_b.sidebarStatus.responding": "正在回应你",
    "common_b.sidebarStatus.currentStepRunningPaused": "当前步骤仍在执行，后续已暂停",
    "common_b.sidebarStatus.workingPartiallyPaused": "正在工作，部分后续步骤已暂停",
    "common_b.sidebarStatus.working": "正在工作",
    "common_b.sidebarStatus.processingInput": "正在处理你的输入",
    "common_b.sidebarStatus.sendingInput": "正在发送你的输入",
    "common_b.sidebarStatus.inputPending": "输入等待处理",
    "common_b.sidebarStatus.workPendingCheck": "工作状态待核对",
    "common_b.sidebarStatus.workPending": "工作待推进",
    "common_b.sidebarStatus.waitingConditions": "等待后续条件",
    "common_b.sidebarStatus.somePaused": "有工作已暂停",
    "common_b.sidebarStatus.objectivePending": "有目标等待推进或处理",
    "common_b.sidebarStatus.noActiveWork": "目前没有进行中的工作",
    "common_b.sidebarStatus.disconnected": "暂未连接",
    "common_b.sidebarStatus.awaitingApproval": "等待你的批准",
    "common_b.sidebarStatus.atLeast": "至少 ",
    "common_b.sidebarStatus.runningPaused": "{prefix}{count} 项工作正在推进，后续已暂停",
    "common_b.sidebarStatus.running": "{prefix}{count} 项工作正在推进",
    "common_b.sidebarStatus.pausedCount": "{prefix}{count} 项工作已暂停",
    "common_b.sidebarStatus.waitingCount": "{prefix}{count} 项工作等待后续条件",
    "common_b.sidebarStatus.noActiveExecution": "目前没有进行中的执行",
    "common_b.objectiveStatus.active": "推进中",
    "common_b.objectiveStatus.cancelled": "已停止",
    "common_b.objectiveStatus.failed": "失败",
    "common_b.objectiveDetail.runnable": "等待推进",
    "common_b.objectiveDetail.leased": "正在评估进展",
    "common_b.objectiveDetail.suspended": "等待恢复推进",

    // ui/ObjectIcon.tsx
    "common_b.objectKind.document": "文档",
    "common_b.objectKind.image": "图片",
    "common_b.objectKind.task": "事项",
    "common_b.objectKind.publication": "读物",
    "common_b.objectKind.website": "网页链接",
    "common_b.objectKind.interactive": "表格",

    // use-application-dock.ts
    "common_b.dock.pinnedToSidebar": "已固定到左侧栏",
    "common_b.dock.orderUpdated": "已更新 Dock 顺序",
    "common_b.dock.removedShortcut": "已从 Dock 移除快捷入口；应用仍保留",

    // useComposerPreferences.ts
    "common_b.composerPrefs.readFailed": "暂时无法读取同步偏好。",
    "common_b.composerPrefs.updateUnconfirmed": "同步偏好暂未确认，请重新选择。",

    // useContentDirectory.ts
    "common_b.contentDir.unavailable": "内容暂不可用，请重试。",
    "common_b.contentDir.changedDuringPaging": "目录在翻页期间发生变化，请刷新后重试。",
    "common_b.contentDir.loadMoreFailed": "更多内容暂未加载，请重试。",

    // useObservedRead.ts
    "common_b.observedRead.scopeChanged": "读取范围已变化。",

    // useProfile.ts
    "common_b.profile.readFailed": "资料暂时无法读取。",
    "common_b.profile.avatarReadFailed": "头像暂时无法读取，请重试。",
    "common_b.profile.identityChanged": "身份已切换，旧操作结果已丢弃。",
    "common_b.profile.receiptMismatch": "保存回执不匹配，请用同一次操作重试。",
    "common_b.profile.savePendingCheck": "保存结果待核对，请用同一次操作重试。",
    "common_b.profile.changedAgain": "资料已再次变化，请重新读取后确认。",
    "common_b.profile.avatarSavePendingCheck": "头像保存结果待核对，请用同一次操作重试。",
    "common_b.profile.avatarRemovePendingCheck": "头像移除结果待核对，请用同一次操作重试。",

    // useSessionEvaluation.ts
    "common_b.useSessionEval.scopeChanged": "工作范围已切换，旧模型设置操作已取消。",
    "common_b.useSessionEval.runtimeDisconnected": "运行服务未连接，模型设置尚未确认。",
    "common_b.useSessionEval.scopeMismatch": "会话模型设置范围不匹配。",
    "common_b.useSessionEval.draftOnly": "首次发送前的模型选择仅属于草稿。",
  } as const;
