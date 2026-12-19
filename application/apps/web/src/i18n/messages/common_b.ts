import { defineMessages } from "../types.js";

export const common_bMessages = defineMessages({
  zh: {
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
  },
  en: {
    // Shared
    "common_b.noProject": "No project",
    "common_b.cancel": "Cancel",
    "common_b.create": "Create",
    "common_b.saving": "Saving…",
    "common_b.requestFailed": "Request failed",
    "common_b.paused": "Paused",
    "common_b.completed": "Completed",
    "common_b.needsAttention": "Needs attention",
    "common_b.statusPendingCheck": "Status pending check",

    // CreateDialog.tsx
    "common_b.create.draftSaveFailed": "Draft could not be saved. Please keep this page open.\n",
    "common_b.create.failed": "Creation failed.",
    "common_b.create.draftSavedCount": "Draft saved · {count} chars",
    "common_b.create.localDraft": "Local draft",
    "common_b.create.documentTitleAttr": "Create document · ⌘Enter / Ctrl+Enter",
    "common_b.create.editorAriaLabel": "New document editor",
    "common_b.create.projectTitleAttr": "Project: {title}",
    "common_b.create.projectSelectAriaLabel": "Document project",
    "common_b.create.objectTitleAriaLabel": "New item title",
    "common_b.create.untitledDocument": "Untitled document",
    "common_b.create.documentBodyAriaLabel": "New document body",
    "common_b.create.newProject": "New project",
    "common_b.create.closeDialogAriaLabel": "Close dialog",
    "common_b.create.projectNameLabel": "Project name",
    "common_b.create.projectNamePlaceholder": "Enter project name",

    // hosted-website-navigation.ts
    "common_b.hostedNav.logoutFailed": "Sign out failed. Please try again later.",

    // live-dictation.ts
    "common_b.dictation.interrupted": "Speech recognition was interrupted. Transcribed text has been kept.",
    "common_b.dictation.cancelled": "Dictation cancelled. Transcribed text has been kept.",
    "common_b.dictation.timeout": "Voice connection timed out. Transcribed text has been kept; please check your network and try again.",
    "common_b.dictation.connectionLost": "Voice connection lost. Transcribed text has been kept.",
    "common_b.dictation.backpressure": "Voice network upload fell behind and dictation stopped. Transcribed text has been kept.",

    // local-preferences.ts
    "common_b.localPrefs.retryModified": "Local retry record was modified by another operation and was not cleared.",
    "common_b.localPrefs.persistOwnerFailed": "Unable to save this window's install retry key. Please restore local storage and retry.",

    // platform-client.ts
    "common_b.platform.duplicatePageItem": "Directory pagination returned the same item twice. Please retry.",
    "common_b.platform.directoryLimitExceeded": "Directory exceeds the current view limit. Please use filters or pagination.",
    "common_b.platform.tooManyContentRefs": "Too many content references requested at once. Please narrow the range.",
    "common_b.platform.ambiguousAppObject": "Multiple instances share the same app object name; cannot determine the original.",
    "common_b.platform.tooManyAppObjectRefs": "Too many app object references requested. Please narrow the range.",
    "common_b.platform.connectionFailed": "Unable to connect right now. Please retry.",

    // platform-workspace-view.ts
    "common_b.workspaceView.accessChangedScript": "Access changed. Please retry loading the script.",
    "common_b.workspaceView.contentRefMismatch": "Referenced content does not match the app original. Please retry.",
    "common_b.workspaceView.bookRefMismatch": "Referenced book does not match the reader original. Please retry.",
    "common_b.workspaceView.scriptUnavailable": "Script original is currently unavailable. Please try again later.",
    "common_b.workspaceView.scriptRevisionInvalid": "Invalid script directory revision. Please retry.",
    "common_b.workspaceView.historyUnavailable": "Chat history is temporarily unavailable; existing messages have been kept. Reconnect and retry.",
    "common_b.workspaceView.defaultName": "My workspace",
    "common_b.workspaceView.taskOriginalMismatch": "Task catalog does not match the original revision. Please retry.",
    "common_b.workspaceView.taskRevisionMismatch": "Task catalog does not match the current revision. Please retry.",
    "common_b.workspaceView.bookCatalogMismatch": "Book catalog does not match the reader original. Please retry.",
    "common_b.workspaceView.contentCatalogMismatch": "Content catalog does not match the app original. Please retry.",
    "common_b.workspaceView.contentCreationMismatch": "Content creation info does not match the app original. Please retry.",

    // profile-autosave.ts
    "common_b.profileAutosave.unconfirmed": "Save result not confirmed. Please retry.",
    "common_b.profileAutosave.saveFailed": "Unable to save settings right now. Please retry.",
    "common_b.profileAutosave.cannotDiscardPending": "The previous save is still unconfirmed. Please retry first; unconfirmed changes cannot be discarded.",
    "common_b.profileAutosave.reloadBeforeResolve": "Please reload settings before resolving conflicts.",
    "common_b.profileAutosave.identityChanged": "Identity changed. The previous settings operation was cancelled.",
    "common_b.profileAutosave.conflict": "Settings were changed elsewhere. Please reload or confirm overwrite.",
    "common_b.profileAutosave.notLoaded": "Settings have not been loaded yet. Please reconnect and retry.",
    "common_b.profileAutosave.readOnly": "Current identity cannot edit these settings.",

    // read-aloud.ts
    "common_b.readAloud.playFailed": "Playback failed. Current position has been saved; you can retry.",
    "common_b.readAloud.failed": "Read aloud failed. Current position has been saved.",

    // reader-dom.ts
    "common_b.readerDom.mismatch": "Page text does not match stored source; selection was not submitted. Please reopen this publication.",
    "common_b.readerDom.selectionTooLong": "Please select no more than 8,000 characters at a time.",

    // resource-actions.tsx
    "common_b.resource.content": "Library item",
    "common_b.resource.task": "Task",
    "common_b.resource.project": "Project",
    "common_b.resource.conversation": "Chat",
    "common_b.resource.backToSource": "Back to original message",
    "common_b.resource.backToSourceTitle": "Jump to the message where this was originally requested",
    "common_b.resource.copyContentId": "Copy library item ID",
    "common_b.resource.copyVersionLink": "Copy link to this version",
    "common_b.resource.copyLink": "Copy link",
    "common_b.resource.contentId": "library item ID",
    "common_b.resource.versionLink": "version link",
    "common_b.resource.linkName": "{name} link",
    "common_b.resource.copyLinkTitle": "{label} · Only people with access can open",
    "common_b.resource.copied": "Copied {name}",
    "common_b.resource.copyFailed": "Failed to copy {name}. Please try again.",

    // resource-links.ts
    "common_b.resourceLink.openFailed": "Could not open link. Please retry.",

    // script-editor-reader.ts
    "common_b.scriptEditor.sourceChanged": "Script reference source changed. Please recheck the original.",
    "common_b.scriptEditor.catalogChanged": "Script catalog or original changed. Please reopen.",
    "common_b.scriptEditor.panelChanged": "Script changed. Please reload this panel.",
    "common_b.scriptEditor.pageCountChanged": "Script pagination count changed. Please retry.",
    "common_b.scriptEditor.pageStalled": "Script pagination did not advance. Please retry.",
    "common_b.scriptEditor.panelIncomplete": "Script panel has not finished loading. Please retry.",

    // session-evaluation-editor.ts
    "common_b.sessionEval.unconfirmed": "Model settings not confirmed.",
    "common_b.sessionEval.reloadFirst": "Please reload model settings for this chat first.",
    "common_b.sessionEval.changed": "Chat model settings changed. Please reload before choosing; newer settings were not overwritten.",
    "common_b.sessionEval.readFailed": "{error} Please reload; your draft has been preserved.",
    "common_b.sessionEval.readOnly": "Model settings for this chat are read-only.",
    "common_b.sessionEval.receiptMismatch": "Model settings receipt mismatch; save result is unconfirmed.",
    "common_b.sessionEval.rejected": "{error} Please adjust the model or reasoning effort; your draft has been preserved.",
    "common_b.sessionEval.saveFailed": "{error} Please reload and do not resend; your draft has been preserved.",

    // sidebar-navigation-model.ts
    "common_b.sidebarNav.addCollaborator": "Add collaborator",
    "common_b.sidebarNav.addCodeProject": "Add project",

    // speech-capture.ts
    "common_b.speechCapture.micUnauthorized": "Microphone permission denied. Please allow access in system settings and try again.",
    "common_b.speechCapture.sampleRateUnsupported": "Current audio device cannot create a speech sampling stream.",
    "common_b.speechCapture.interrupted": "Speech capture was interrupted. Transcribed text has been kept; please start again.",
    "common_b.speechCapture.micDisconnected": "Microphone disconnected. Transcribed text has been kept.",
    "common_b.speechCapture.tailTimeout": "Timed out processing trailing audio. Transcribed text has been kept.",

    // speech-queue.ts
    "common_b.speechQueue.failed": "Speech recognition failed. Pending audio is preserved for retry.",

    // startup-preload.ts
    "common_b.startup.sessionExpired": "Session expired. Please sign in again.",
    "common_b.startup.requestFailed": "Request failed.",
    "common_b.startup.waking": "Waking up cloud workspace, please wait…",

    // subject-schedules-model.ts
    "common_b.schedule.timePendingCheck": "Time pending check",
    "common_b.schedule.everyHours": "Every {count}h",
    "common_b.schedule.everyMinutes": "Every {count}m",
    "common_b.schedule.everySeconds": "Every {count}s",
    "common_b.schedule.cancelled": "Cancelled",
    "common_b.schedule.dispatched": "Triggered",
    "common_b.schedule.waitingDependency": "Waiting on prerequisite",
    "common_b.schedule.waitingTrigger": "Waiting to trigger",

    // subject-sidebar-model.ts
    "common_b.sidebarStatus.cannotRead": "Unable to read work status",
    "common_b.sidebarStatus.approvalAndWorking": "Action awaiting your approval; other work continues",
    "common_b.sidebarStatus.approvalWaiting": "Action awaiting your approval",
    "common_b.sidebarStatus.responding": "Responding to you",
    "common_b.sidebarStatus.currentStepRunningPaused": "Current step still running; follow-ups paused",
    "common_b.sidebarStatus.workingPartiallyPaused": "Working; some follow-up steps paused",
    "common_b.sidebarStatus.working": "Working",
    "common_b.sidebarStatus.processingInput": "Processing your input",
    "common_b.sidebarStatus.sendingInput": "Sending your input",
    "common_b.sidebarStatus.inputPending": "Input waiting to be processed",
    "common_b.sidebarStatus.workPendingCheck": "Work status pending check",
    "common_b.sidebarStatus.workPending": "Work ready to advance",
    "common_b.sidebarStatus.waitingConditions": "Waiting for follow-up conditions",
    "common_b.sidebarStatus.somePaused": "Some work paused",
    "common_b.sidebarStatus.objectivePending": "Objectives waiting to advance",
    "common_b.sidebarStatus.noActiveWork": "No active work right now",
    "common_b.sidebarStatus.disconnected": "Not connected",
    "common_b.sidebarStatus.awaitingApproval": "Awaiting your approval",
    "common_b.sidebarStatus.atLeast": "At least ",
    "common_b.sidebarStatus.runningPaused": "{prefix}{count} active, follow-ups paused",
    "common_b.sidebarStatus.running": "{prefix}{count} active",
    "common_b.sidebarStatus.pausedCount": "{prefix}{count} paused",
    "common_b.sidebarStatus.waitingCount": "{prefix}{count} waiting for conditions",
    "common_b.sidebarStatus.noActiveExecution": "No active executions right now",
    "common_b.objectiveStatus.active": "Active",
    "common_b.objectiveStatus.cancelled": "Stopped",
    "common_b.objectiveStatus.failed": "Failed",
    "common_b.objectiveDetail.runnable": "Ready to advance",
    "common_b.objectiveDetail.leased": "Evaluating progress",
    "common_b.objectiveDetail.suspended": "Waiting to resume",

    // ui/ObjectIcon.tsx
    "common_b.objectKind.document": "Document",
    "common_b.objectKind.image": "Image",
    "common_b.objectKind.task": "Task",
    "common_b.objectKind.publication": "Publication",
    "common_b.objectKind.website": "Web link",
    "common_b.objectKind.interactive": "Table",

    // use-application-dock.ts
    "common_b.dock.pinnedToSidebar": "Pinned to sidebar",
    "common_b.dock.orderUpdated": "Dock order updated",
    "common_b.dock.removedShortcut": "Removed shortcut from Dock; app is kept",

    // useComposerPreferences.ts
    "common_b.composerPrefs.readFailed": "Unable to load sync preferences right now.",
    "common_b.composerPrefs.updateUnconfirmed": "Sync preference was not confirmed. Please select again.",

    // useContentDirectory.ts
    "common_b.contentDir.unavailable": "Content temporarily unavailable. Please retry.",
    "common_b.contentDir.changedDuringPaging": "Directory changed while paging. Please refresh and retry.",
    "common_b.contentDir.loadMoreFailed": "Could not load more items. Please retry.",

    // useObservedRead.ts
    "common_b.observedRead.scopeChanged": "Read scope changed.",

    // useProfile.ts
    "common_b.profile.readFailed": "Unable to load profile right now.",
    "common_b.profile.avatarReadFailed": "Unable to load avatar right now. Please retry.",
    "common_b.profile.identityChanged": "Identity changed; previous operation result was discarded.",
    "common_b.profile.receiptMismatch": "Save receipt mismatch. Please retry with the same operation.",
    "common_b.profile.savePendingCheck": "Save result pending check. Please retry with the same operation.",
    "common_b.profile.changedAgain": "Profile changed again. Please reload and confirm.",
    "common_b.profile.avatarSavePendingCheck": "Avatar save result pending check. Please retry with the same operation.",
    "common_b.profile.avatarRemovePendingCheck": "Avatar removal result pending check. Please retry with the same operation.",

    // useSessionEvaluation.ts
    "common_b.useSessionEval.scopeChanged": "Scope changed. Previous model settings operation was cancelled.",
    "common_b.useSessionEval.runtimeDisconnected": "Runtime disconnected. Model settings are not yet confirmed.",
    "common_b.useSessionEval.scopeMismatch": "Chat model settings scope mismatch.",
    "common_b.useSessionEval.draftOnly": "Model selection before the first message applies to the draft only.",
  },
});
