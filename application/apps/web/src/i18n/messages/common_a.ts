import { defineMessages } from "../types.js";

export const common_aMessages = defineMessages({
  zh: {
    // SelectionActions.tsx
    "common_a.selection.colorYellow": "琥珀黄",
    "common_a.selection.colorGreen": "薄荷绿",
    "common_a.selection.colorBlue": "晴空蓝",
    "common_a.selection.colorPink": "珊瑚粉",
    "common_a.selection.toolbarLabel": "选中文本操作",
    "common_a.selection.rewrite": "局部改写",
    "common_a.selection.quickHighlightGroup": "快捷高亮",
    "common_a.selection.highlightAria": "高亮选文",
    "common_a.selection.highlight": "高亮",
    "common_a.selection.colorHighlight": "{color}高亮",
    "common_a.selection.highlightNote": "高亮笔记",
    "common_a.selection.addNoteAria": "添加笔记",
    "common_a.selection.addAnnotationTitle": "添加批注",
    "common_a.selection.annotate": "批注",
    "common_a.selection.discussAria": "讨论选中文字",
    "common_a.selection.discuss": "讨论",
    "common_a.selection.ask": "加入对话",
    "common_a.selection.askAria": "将选文加入对话",
    "common_a.selection.read": "朗读",

    // SidebarResizeHandle.tsx
    "common_a.sidebar.resizeLabel": "调整左侧栏宽度",
    "common_a.sidebar.compactMode": "图标模式",
    "common_a.sidebar.widthPixels": "侧栏宽度 {width} 像素",
    "common_a.sidebar.resizeTitle": "拖动调整侧栏宽度",

    // SidebarToggle.tsx
    "common_a.sidebar.hideLeft": "隐藏侧边栏",
    "common_a.sidebar.showLeft": "显示侧边栏",
    "common_a.sidebar.hideRight": "隐藏右侧栏",
    "common_a.sidebar.showRight": "显示右侧栏",

    // StartupButterflyStage.tsx
    "common_a.startup.loadingWorkspace": "正在加载工作空间…",

    // SubjectLogo.tsx
    "common_a.subjectLogo.actionPermissions": "授权",
    "common_a.subjectLogo.actionActivity": "活动",
    "common_a.subjectLogo.ariaLabel": "{name} · {label} · 查看{action}",
    "common_a.subjectLogo.title": "{label} · 查看{action}",

    // SubjectObjectiveDialog.tsx
    "common_a.objectiveDialog.loadError": "无法读取完整目标。",
    "common_a.objectiveDialog.unavailableReconnect": "连接恢复后可操作",
    "common_a.objectiveDialog.unavailableReadOnly": "此目标仅可查看",
    "common_a.objectiveDialog.actionUnconfirmed":
      "操作结果未确认，请核对最新状态。",
    "common_a.objectiveDialog.saved": "已保存",
    "common_a.objectiveDialog.refreshFailed":
      "最新状态暂时无法读取，请核对后再操作。",
    "common_a.objectiveDialog.supplementError":
      "暂时无法关联目标，请稍后再试。",
    "common_a.objectiveDialog.copied": "已复制完整目标",
    "common_a.objectiveDialog.copyFailed": "复制失败，请选中目标文字后复制。",
    "common_a.objectiveDialog.titleReading": "目标",
    "common_a.objectiveDialog.titleEdit": "编辑目标",
    "common_a.objectiveDialog.titleRecords": "执行记录",
    "common_a.objectiveDialog.titleDelete": "删除这个目标？",
    "common_a.objectiveDialog.statusUnavailable": "目标状态暂时无法读取",
    "common_a.objectiveDialog.actionsLabel": "目标操作",
    "common_a.objectiveDialog.supplementAfterResume": "恢复目标后可补充",
    "common_a.objectiveDialog.supplementNoTarget": "当前没有可接收补充的执行",
    "common_a.objectiveDialog.supplement": "补充目标",
    "common_a.objectiveDialog.copyFull": "复制完整目标",
    "common_a.objectiveDialog.resume": "恢复",
    "common_a.objectiveDialog.pause": "暂停",
    "common_a.objectiveDialog.moreActions": "更多目标操作",
    "common_a.objectiveDialog.optionsMenu": "目标选项",
    "common_a.objectiveDialog.delete": "删除目标",
    "common_a.objectiveDialog.back": "返回目标",
    "common_a.objectiveDialog.close": "关闭目标",
    "common_a.objectiveDialog.fullRegionLabel": "完整目标",
    "common_a.objectiveDialog.loadingFull": "正在读取完整目标…",
    "common_a.objectiveDialog.editHint":
      "修改目标内容，不改变已有执行记录或自动恢复已暂停的目标。",
    "common_a.objectiveDialog.contentLabel": "目标内容",
    "common_a.objectiveDialog.staleRevision":
      "目标已更新。你的修改仍保留；请返回核对最新目标后再编辑。",
    "common_a.objectiveDialog.recordsRegionLabel": "目标执行记录",
    "common_a.objectiveDialog.noRecords": "当前概览中暂无关联执行记录。",
    "common_a.objectiveDialog.recordsTruncated":
      "这里只列出当前已读取的关联执行，不代表完整历史。",
    "common_a.objectiveDialog.deleteWarning":
      "删除会停止目标的自动推进。已有内容和执行记录会保留，已发生的操作不会撤回。",
    "common_a.objectiveDialog.deleteConfirmActions": "删除目标确认",
    "common_a.objectiveDialog.editActions": "编辑目标操作",
    "common_a.objectiveDialog.keepObjective": "保留目标",
    "common_a.objectiveDialog.cancel": "取消",
    "common_a.objectiveDialog.deleting": "删除中…",
    "common_a.objectiveDialog.saving": "保存中…",
    "common_a.objectiveDialog.confirmDelete": "确认删除",
    "common_a.objectiveDialog.saveChanges": "保存修改",

    // SubjectObjectives.tsx
    "common_a.objectives.view": "查看目标",
    "common_a.objectives.controlUnconfirmed": "目标操作未确认，请核对状态。",
    "common_a.objectives.relatedLabel": "关联目标",
    "common_a.objectives.label": "目标",
    "common_a.objectives.waitingApprovalAndReply": "等你审批和回复",
    "common_a.objectives.waitingApproval": "等待你的批准",
    "common_a.objectives.waitingReply": "等待你回复",
    "common_a.objectives.resume": "继续目标",
    "common_a.objectives.pause": "暂停目标",
    "common_a.objectives.supplementPendingInput": "补充 · 有待答问题",
    "common_a.objectives.supplement": "补充目标",
    "common_a.objectives.statusPendingCheck": "状态待核对",
    "common_a.objectives.linkedExecutions": "{count} 个关联执行",
    "common_a.objectives.runningExecutions": "{count} 条执行中",
    "common_a.objectives.objectiveStatusPendingCheck": "目标状态待核对",
    "common_a.objectives.noLinkedExecutions": "当前概览中没有关联执行",
    "common_a.objectives.technicalDetails": "技术详情",
    "common_a.objectives.ended": "已结束目标",
    "common_a.objectives.scopeChanged": "当前工作范围已变化，未切换补充目标。",

    // UserInputPreview.tsx
    "common_a.userInput.pendingQuestions": "待答问题",
    "common_a.userInput.supplementPendingTitle": "补充 · 有待答问题",
    "common_a.userInput.supplementLabel": "补充",

    // WorkspaceNotice.tsx
    "common_a.notice.closeToast": "关闭提示",
    "common_a.notice.close": "关闭",
    "common_a.notice.retryHistory": "重试读取对话历史",

    // WorkspaceViews.tsx
    "common_a.projects.storageError": "筛选暂时无法保存，当前页面仍可使用。",
    "common_a.projects.statusActive": "使用中",
    "common_a.projects.statusArchived": "已归档",
    "common_a.projects.statusDeleted": "已删除",
    "common_a.projects.sortRecent": "最近活动",
    "common_a.projects.sortName": "名称",
    "common_a.projects.directoryLabel": "项目目录",
    "common_a.projects.scopeCount": "{status} · {count} 项",
    "common_a.projects.scopeSelectLabel": "项目范围",
    "common_a.projects.searchLabel": "搜索项目",
    "common_a.projects.clearSearchAria": "清除项目搜索",
    "common_a.projects.sortSelectLabel": "项目排序",
    "common_a.projects.filterLabel": "筛选项目：{status}",
    "common_a.projects.filterMenuLabel": "筛选项目",
    "common_a.projects.scopeField": "范围",
    "common_a.projects.filterScopeSelectLabel": "筛选项目范围",
    "common_a.projects.sortField": "排序",
    "common_a.projects.filterSortSelectLabel": "筛选项目排序",
    "common_a.projects.create": "创建项目",
    "common_a.projects.openProject": "打开项目：{title}",
    "common_a.projects.isolatedContext": "独立上下文",
    "common_a.projects.contentCount": "{count} 项内容",
    "common_a.projects.todoCount": "{count} 项待推进",
    "common_a.projects.recentActivityDate": "最近活动 {date}",
    "common_a.projects.restoreProject": "恢复项目：{title}",
    "common_a.projects.restore": "恢复",
    "common_a.projects.emptySearch": "在{status}项目中未找到结果",
    "common_a.projects.emptyArchived": "没有已归档项目",
    "common_a.projects.emptyDeleted": "没有已删除项目",
    "common_a.projects.emptyActive": "还没有项目",
    "common_a.projects.clearSearch": "清除搜索",
    "common_a.projects.viewActive": "查看使用中的项目",
    "common_a.projects.newProject": "新建项目",

    // application-presentation.ts
    "common_a.appPresentation.projectUnavailable": "当前项目不可用于新输入。",
    "common_a.appPresentation.installationInactive":
      "应用安装已停用或不可用，可在应用管理中设置。",
    "common_a.appPresentation.notGranted":
      "尚未允许数据访问，可在应用管理中设置。",
    "common_a.appPresentation.noActiveConnection":
      "没有已启用的数据连接，可在应用管理中设置。",

    // application-transport.ts
    "common_a.transport.desktopRequired": "当前操作需要桌面端支持。",
    "common_a.transport.invalidDownloadTicket": "文件下载凭证无效。",
    "common_a.transport.invalidRequest": "请求格式无效。",
    "common_a.transport.requestCancelledNoRollback":
      "请求已取消；已提交的操作不会回滚。",
    "common_a.transport.identitySwitching": "身份正在切换，请稍后重试。",
    "common_a.transport.requestCancelled": "请求已取消",
    "common_a.transport.identitySwitchedDiscarded":
      "身份已切换，旧响应已丢弃。",
    "common_a.transport.windowContractMismatch": "窗口响应不符合固定契约。",
    "common_a.transport.appUnavailable": "应用暂时不可用。",

    // auto-sandbox-policy.ts
    "common_a.sandbox.requestFailed": "请求失败，请稍后重试。",
    "common_a.sandbox.readStatusFailed": "读取云端沙盒状态失败。",
    "common_a.sandbox.autoEnableFailed": "自动开启云端沙盒失败。",

    // browser-connector.ts
    "common_a.browserConnector.notConnectedTitle": "尚未连接",
    "common_a.browserConnector.notConnectedDesc":
      "从浏览器工具栏打开 Morphz，连接当前对话。",
    "common_a.browserConnector.pausedTitle": "连接已暂停",
    "common_a.browserConnector.pausedDesc":
      "请确认当前账号和会话，再从浏览器工具栏重新连接。",
    "common_a.browserConnector.reconnectingTitle": "正在恢复连接",
    "common_a.browserConnector.reconnectingDesc":
      "恢复后先核对任务进度，已提交的操作不会自动重发。",
    "common_a.browserConnector.workspaceUnavailable": "工作区暂时不可用。",
    "common_a.browserConnector.disconnectAll": "断开此浏览器的全部工作区",
    "common_a.browserConnector.disconnectAndClose": "断开并关闭",
    "common_a.browserConnector.connectedTitle": "浏览器工作区已连接",
    "common_a.browserConnector.connectedMultipleDesc":
      "此固定页连接了 {count} 个会话的工作区。断开会同时停止这些会话的网页控制。",
    "common_a.browserConnector.connectedProfileDesc":
      "可以关闭对话页。重启浏览器会恢复最近连接的工作区。关闭这个固定标签页即可断开。",
    "common_a.browserConnector.connectedSingleDesc":
      "可以关闭对话页。保留这个标签页，Morphz 就能继续访问当前会话的工作区和你授权的网站。",
    "common_a.browserConnector.interruptedTitle": "连接暂时中断",
    "common_a.browserConnector.interruptedDesc":
      "正在等待当前执行节点重新连接。",
    "common_a.browserConnector.disconnectingTitle": "正在断开工作区",
    "common_a.browserConnector.disconnectingDesc":
      "正在等待已开始的操作完成…",

    // browser-extension.ts
    "common_a.browserExtension.copiedNotice": "{address} 已复制",
    "common_a.browserExtension.copied": "已复制",
    "common_a.browserExtension.manualCopyNotice": "请手动复制选中的地址。",
    "common_a.browserExtension.manualCopy": "请手动复制",
    "common_a.browserExtension.copy": "复制",

    // browser-file-preview.ts
    "common_a.browserPreview.openInOriginalBrowser":
      "请在保存文件的原浏览器打开。",
    "common_a.browserPreview.fileMissing": "文件已不在当前浏览器的工作区。",
    "common_a.browserPreview.currentBrowser": "当前浏览器",

    // client.ts
    "common_a.client.invalidReferenceSource":
      "引用内容不是可读取的原件，请重新选择来源。",
    "common_a.client.requireUnifiedSession": "消息必须通过统一 Session 发送。",
    "common_a.client.invalidOrganizeParams":
      "内容整理参数无效，未修改内容。",
    "common_a.client.contentNotOrganizable":
      "所选内容当前不可整理，未修改目录。",
    "common_a.client.selectTargetProject": "请选择目标项目。",
    "common_a.client.unsupportedTaskInitialState":
      "此事项包含尚未接通的初始状态或关联；未创建事项。",
    "common_a.client.taskVersionChanged": "事项版本已变化，请刷新后重试。",
    "common_a.client.useTaskExecutionAction":
      "请使用事项执行操作调整执行轮次；事项未保存。",
    "common_a.client.unsupportedTaskSchedule":
      "此次修改涉及尚未接通的事项安排；事项未保存。",
    "common_a.client.taskPriorityByOrder":
      "事项优先级由列表顺序决定，请调整顺序。",
    "common_a.client.candidateRequiresAgent":
      "候选须由绑定真实生成输入的 Agent 提交；未执行客户端直接提交命令。",
    "common_a.client.scriptCatalogMismatch":
      "剧本目录与所选剧本不一致，未执行操作。",
    "common_a.client.workspaceUnavailable": "原工作空间不可用或无访问权限。",
    "common_a.client.opNotSupported":
      "「{op}」尚未接通新数据模型；操作未写入旧库。",
    "common_a.client.directoryUpdatedRetry": "目录在读取期间已更新，请重试。",
    "common_a.client.conversationUpdatedRetry":
      "会话在读取期间已更新，请重试。",
    "common_a.client.cloudWakingRetry":
      "云端工作空间正在唤醒中，正在自动重试…",
    "common_a.client.appDataLoadFailed": "暂时无法读取应用数据，请重试。",
    "common_a.client.identityChangedScriptNotRead": "身份已变化，剧本未读取。",
    "common_a.client.identityOrScopeChangedScriptNotRead":
      "身份或访问范围已变化，剧本未读取。",
    "common_a.client.scriptCatalogOutOfSync":
      "剧本目录与应用原件不一致，请刷新后重试。",
    "common_a.client.appNotReady": "应用尚未就绪，请稍后重试。",
    "common_a.client.loginChangedReaddFile": "当前登录已变化，请重新添加文件。",
    "common_a.client.identitySwitchedFileNotSent": "身份已切换，文件未发送。",
    "common_a.client.importCommittedRefreshFailed":
      "导入已提交，但内容目录尚未刷新；请重试同一文件。",
    "common_a.client.identitySwitchedImportUnconfirmed":
      "身份已切换，导入结果尚未确认。",
    "common_a.client.invalidSpeechResponse": "语音响应格式无效。",
    "common_a.client.identityChangedTaskTrace":
      "身份已变化，无法读取事项执行过程。",
    "common_a.client.identityChangedTaskResponses":
      "身份已变化，无法读取事项协作流。",
    "common_a.client.projectOverviewUnavailable":
      "项目概览暂不可用，请稍后重试。",
    "common_a.client.projectAppLinksUnavailable":
      "项目关联应用暂不可用，请稍后重试。",
    "common_a.client.connectionUnavailable": "当前连接暂不可用，请稍后重试。",
    "common_a.client.contentCatalogUnavailable":
      "内容目录暂不可用，请稍后重试。",
    "common_a.client.identityChangedResearch": "身份已变化，请重新查找。",
    "common_a.client.identityOrScopeChangedResearch":
      "身份或访问范围已变化，请重新查找。",
    "common_a.client.identityChangedReload": "身份已变化，请重新读取。",
    "common_a.client.identityOrScopeChangedReload":
      "身份或访问范围已变化，请重新读取。",
    "common_a.client.unknownActor": "未知参与者",

    // code-highlight.ts
    "common_a.codeHighlight.htmlPreview": "HTML 预览",

    // cognitive-app-client.ts
    "common_a.cognitiveClient.requestCancelledNoRollback":
      "请求已取消；已提交的操作不会回滚。",
    "common_a.cognitiveClient.invalidRequest": "请求格式无效。",
    "common_a.cognitiveClient.responseContractMismatch":
      "应用响应不符合固定契约。",
    "common_a.cognitiveClient.invalidCatalogRequest": "目录请求格式无效。",
    "common_a.cognitiveClient.catalogPagingContractMismatch":
      "应用目录分页不符合固定契约。",
    "common_a.cognitiveClient.catalogOutOfBudget":
      "应用目录超出完整加载范围，请使用分页或筛选入口。",

    // components/AppInlineBlocks.tsx
    "common_a.appInlineBlocks.label": "应用卡片",

    // components/ui/dialog.tsx
    "common_a.dialog.close": "关闭",

    // composer-creation-model.ts
    "common_a.creation.scriptLabel": "构思剧本",
    "common_a.creation.scriptApp": "剧本工作室",
    "common_a.creation.taskLabel": "新建事项",
    "common_a.creation.taskApp": "事项",
    "common_a.creation.documentLabel": "起草文档",
    "common_a.creation.documentApp": "资料",
    "common_a.creation.conflictBoundApp":
      "当前输入已关联应用或原件，请先处理原草稿，再准备新建。原草稿已保留。",
    "common_a.creation.conflictPendingContent":
      "输入框中有未发送内容或意图，请先处理原草稿，再准备新建。原草稿已保留。",
    "common_a.creation.defaultPrompt":
      "请使用「{application}」的「{intent}」能力，帮我准备新的内容。",
    "common_a.creation.invalidIntent": "新建意图无效，原草稿已保留。",
    "common_a.creation.conflictDedicatedWork":
      "当前输入已关联专用工作，请先处理原草稿，再选择新建。原草稿已保留。",

    // composer-drafts.ts
    "common_a.composerDrafts.conflictDedicated":
      "目标输入中已有专用请求，请先处理原请求；原输入已保留。",
    "common_a.composerDrafts.tooLong":
      "追加后正文超过 30000 字，请缩短文字；原输入已保留。",

    // composer-execution-files.ts
    "common_a.executionFiles.loginChangedRepickFolder":
      "当前登录已变化。请重新选择本机文件夹。",
    "common_a.executionFiles.browserWorkspace": "浏览器工作区",
    "common_a.executionFiles.unreadableDroppedFolder":
      "无法读取拖入的文件夹，请重新选择。",
    "common_a.executionFiles.desktopFileUnavailable":
      "本机文件连接不可用，请重新打开 Desktop 后重试。",
    "common_a.executionFiles.browserCannotStage": "当前浏览器无法暂存本地文件。",
    "common_a.executionFiles.loginChangedFilesKept":
      "当前登录已变化。文件已保留。",
    "common_a.executionFiles.loginChangedRetry": "当前登录已变化，请重试。",

    // composer-settings-summary.ts
    "common_a.composerSettings.unconfiguredModel": "未配置模型",

    // conflict-diff.ts
    "common_a.conflictDiff.view": "视图：{value}",
    "common_a.conflictDiff.layoutTable": "表格",
    "common_a.conflictDiff.layoutForm": "记录",
    "common_a.conflictDiff.layoutReport": "统计",
    "common_a.conflictDiff.description": "说明：{value}",
    "common_a.conflictDiff.none": "无",
    "common_a.conflictDiff.fields": "字段：{value}",
    "common_a.conflictDiff.requiredSuffix": ",必填",
    "common_a.conflictDiff.yes": "是",
    "common_a.conflictDiff.no": "否",
    "common_a.conflictDiff.row": "第 {index} 行：{pairs}",
    "common_a.conflictDiff.execPlanned": "待处理",
    "common_a.conflictDiff.execActive": "进行中",
    "common_a.conflictDiff.execWaiting": "等待",
    "common_a.conflictDiff.execCompleted": "已完成",
    "common_a.conflictDiff.execCancelled": "已取消",
    "common_a.conflictDiff.status": "状态：{value}",
    "common_a.conflictDiff.assignee": "负责人：{value}",
    "common_a.conflictDiff.unassigned": "未指派",
    "common_a.conflictDiff.dueDate": "截止日期：{value}",
    "common_a.conflictDiff.unset": "未设置",
    "common_a.conflictDiff.model": "模型：{value}",
    "common_a.conflictDiff.imageAsset": "图片资源：{assetId}\n描述：{alt}",
    "common_a.conflictDiff.website": "网址：{url}\n说明：{description}",

    // core-surface-applications.ts
    "common_a.coreSurface.dialogueTitle": "对话",
    "common_a.coreSurface.dialogueDescription": "与 Morphz 对话并切换会话。",
    "common_a.coreSurface.inboxTitle": "事项",
    "common_a.coreSurface.inboxDescription":
      "查看待处理、审批与正在进行的事项。",
    "common_a.coreSurface.contentTitle": "资料",
    "common_a.coreSurface.projectsTitle": "项目",
    "common_a.coreSurface.projectsDescription": "管理工作空间项目与项目对话。",

    // edge-pairing-commands.ts
    "common_a.edgePairing.validTenMinutes": "10 分钟内有效",
    "common_a.edgePairing.expired": "配对码已过期",
    "common_a.edgePairing.expiresIn": "{time} 后过期",
  },
  en: {
    // SelectionActions.tsx
    "common_a.selection.colorYellow": "Amber",
    "common_a.selection.colorGreen": "Mint",
    "common_a.selection.colorBlue": "Sky blue",
    "common_a.selection.colorPink": "Coral",
    "common_a.selection.toolbarLabel": "Selected text actions",
    "common_a.selection.rewrite": "Rewrite",
    "common_a.selection.quickHighlightGroup": "Quick highlight",
    "common_a.selection.highlightAria": "Highlight selection",
    "common_a.selection.highlight": "Highlight",
    "common_a.selection.colorHighlight": "Highlight in {color}",
    "common_a.selection.highlightNote": "Highlight note",
    "common_a.selection.addNoteAria": "Add note",
    "common_a.selection.addAnnotationTitle": "Add annotation",
    "common_a.selection.annotate": "Annotate",
    "common_a.selection.discussAria": "Discuss selected text",
    "common_a.selection.discuss": "Discuss",
    "common_a.selection.ask": "Add to chat",
    "common_a.selection.askAria": "Add selection to chat",
    "common_a.selection.read": "Read aloud",

    // SidebarResizeHandle.tsx
    "common_a.sidebar.resizeLabel": "Resize left sidebar",
    "common_a.sidebar.compactMode": "Icon mode",
    "common_a.sidebar.widthPixels": "Sidebar width {width} pixels",
    "common_a.sidebar.resizeTitle": "Drag to resize sidebar",

    // SidebarToggle.tsx
    "common_a.sidebar.hideLeft": "Hide sidebar",
    "common_a.sidebar.showLeft": "Show sidebar",
    "common_a.sidebar.hideRight": "Hide right panel",
    "common_a.sidebar.showRight": "Show right panel",

    // StartupButterflyStage.tsx
    "common_a.startup.loadingWorkspace": "Loading workspace…",

    // SubjectLogo.tsx
    "common_a.subjectLogo.actionPermissions": "permissions",
    "common_a.subjectLogo.actionActivity": "activity",
    "common_a.subjectLogo.ariaLabel": "{name} · {label} · View {action}",
    "common_a.subjectLogo.title": "{label} · View {action}",

    // SubjectObjectiveDialog.tsx
    "common_a.objectiveDialog.loadError": "Unable to load the full objective.",
    "common_a.objectiveDialog.unavailableReconnect":
      "Available once reconnected",
    "common_a.objectiveDialog.unavailableReadOnly":
      "This objective is view-only",
    "common_a.objectiveDialog.actionUnconfirmed":
      "Action not confirmed. Please check the latest status.",
    "common_a.objectiveDialog.saved": "Saved",
    "common_a.objectiveDialog.refreshFailed":
      "Unable to load the latest status. Please verify before continuing.",
    "common_a.objectiveDialog.supplementError":
      "Unable to link this objective right now. Please try again later.",
    "common_a.objectiveDialog.copied": "Copied full objective",
    "common_a.objectiveDialog.copyFailed":
      "Copy failed. Please select and copy the objective text.",
    "common_a.objectiveDialog.titleReading": "Objective",
    "common_a.objectiveDialog.titleEdit": "Edit objective",
    "common_a.objectiveDialog.titleRecords": "Execution history",
    "common_a.objectiveDialog.titleDelete": "Delete this objective?",
    "common_a.objectiveDialog.statusUnavailable":
      "Objective status is temporarily unavailable",
    "common_a.objectiveDialog.actionsLabel": "Objective actions",
    "common_a.objectiveDialog.supplementAfterResume":
      "Resume objective to add input",
    "common_a.objectiveDialog.supplementNoTarget":
      "No active execution can accept follow-up input",
    "common_a.objectiveDialog.supplement": "Follow up on objective",
    "common_a.objectiveDialog.copyFull": "Copy full objective",
    "common_a.objectiveDialog.resume": "Resume",
    "common_a.objectiveDialog.pause": "Pause",
    "common_a.objectiveDialog.moreActions": "More objective actions",
    "common_a.objectiveDialog.optionsMenu": "Objective options",
    "common_a.objectiveDialog.delete": "Delete objective",
    "common_a.objectiveDialog.back": "Back to objective",
    "common_a.objectiveDialog.close": "Close objective",
    "common_a.objectiveDialog.fullRegionLabel": "Full objective",
    "common_a.objectiveDialog.loadingFull": "Loading full objective…",
    "common_a.objectiveDialog.editHint":
      "Editing the objective text will not change existing execution history or automatically resume a paused objective.",
    "common_a.objectiveDialog.contentLabel": "Objective content",
    "common_a.objectiveDialog.staleRevision":
      "This objective has been updated. Your draft is preserved; return to review the latest version before editing.",
    "common_a.objectiveDialog.recordsRegionLabel": "Objective execution history",
    "common_a.objectiveDialog.noRecords":
      "No linked executions in the current overview.",
    "common_a.objectiveDialog.recordsTruncated":
      "Only currently loaded linked executions are listed here, not the full history.",
    "common_a.objectiveDialog.deleteWarning":
      "Deleting stops automatic progress on this objective. Existing content and execution history will be kept, and completed actions will not be reverted.",
    "common_a.objectiveDialog.deleteConfirmActions":
      "Confirm objective deletion",
    "common_a.objectiveDialog.editActions": "Edit objective actions",
    "common_a.objectiveDialog.keepObjective": "Keep objective",
    "common_a.objectiveDialog.cancel": "Cancel",
    "common_a.objectiveDialog.deleting": "Deleting…",
    "common_a.objectiveDialog.saving": "Saving…",
    "common_a.objectiveDialog.confirmDelete": "Confirm delete",
    "common_a.objectiveDialog.saveChanges": "Save changes",

    // SubjectObjectives.tsx
    "common_a.objectives.view": "View objective",
    "common_a.objectives.controlUnconfirmed":
      "Objective action not confirmed. Please check status.",
    "common_a.objectives.relatedLabel": "Linked objectives",
    "common_a.objectives.label": "Objectives",
    "common_a.objectives.waitingApprovalAndReply":
      "Awaiting your approval and reply",
    "common_a.objectives.waitingApproval": "Awaiting your approval",
    "common_a.objectives.waitingReply": "Awaiting your reply",
    "common_a.objectives.resume": "Resume objective",
    "common_a.objectives.pause": "Pause objective",
    "common_a.objectives.supplementPendingInput":
      "Follow up · question pending",
    "common_a.objectives.supplement": "Follow up on objective",
    "common_a.objectives.statusPendingCheck": "Status pending check",
    "common_a.objectives.linkedExecutions": "{count} linked executions",
    "common_a.objectives.runningExecutions": "{count} running",
    "common_a.objectives.objectiveStatusPendingCheck":
      "Objective status pending check",
    "common_a.objectives.noLinkedExecutions":
      "No linked executions in the current overview",
    "common_a.objectives.technicalDetails": "Technical details",
    "common_a.objectives.ended": "Ended objectives",
    "common_a.objectives.scopeChanged":
      "Current scope changed. Follow-up objective was not switched.",

    // UserInputPreview.tsx
    "common_a.userInput.pendingQuestions": "Pending question",
    "common_a.userInput.supplementPendingTitle":
      "Follow up · question pending",
    "common_a.userInput.supplementLabel": "Follow up",

    // WorkspaceNotice.tsx
    "common_a.notice.closeToast": "Dismiss notice",
    "common_a.notice.close": "Close",
    "common_a.notice.retryHistory": "Retry loading chat history",

    // WorkspaceViews.tsx
    "common_a.projects.storageError":
      "Filters couldn't be saved right now, but this page still works.",
    "common_a.projects.statusActive": "Active",
    "common_a.projects.statusArchived": "Archived",
    "common_a.projects.statusDeleted": "Deleted",
    "common_a.projects.sortRecent": "Recent activity",
    "common_a.projects.sortName": "Name",
    "common_a.projects.directoryLabel": "Projects directory",
    "common_a.projects.scopeCount": "{status} · {count}",
    "common_a.projects.scopeSelectLabel": "Project status",
    "common_a.projects.searchLabel": "Search projects",
    "common_a.projects.clearSearchAria": "Clear project search",
    "common_a.projects.sortSelectLabel": "Sort projects",
    "common_a.projects.filterLabel": "Filter projects: {status}",
    "common_a.projects.filterMenuLabel": "Filter projects",
    "common_a.projects.scopeField": "Status",
    "common_a.projects.filterScopeSelectLabel": "Filter by project status",
    "common_a.projects.sortField": "Sort",
    "common_a.projects.filterSortSelectLabel": "Sort filtered projects",
    "common_a.projects.create": "Create project",
    "common_a.projects.openProject": "Open project: {title}",
    "common_a.projects.isolatedContext": "Isolated context",
    "common_a.projects.contentCount": "{count} items",
    "common_a.projects.todoCount": "{count} to do",
    "common_a.projects.recentActivityDate": "Active {date}",
    "common_a.projects.restoreProject": "Restore project: {title}",
    "common_a.projects.restore": "Restore",
    "common_a.projects.emptySearch": "No {status} projects match your search",
    "common_a.projects.emptyArchived": "No archived projects",
    "common_a.projects.emptyDeleted": "No deleted projects",
    "common_a.projects.emptyActive": "No projects yet",
    "common_a.projects.clearSearch": "Clear search",
    "common_a.projects.viewActive": "View active projects",
    "common_a.projects.newProject": "New project",

    // application-presentation.ts
    "common_a.appPresentation.projectUnavailable":
      "The current project is unavailable for new input.",
    "common_a.appPresentation.installationInactive":
      "App installation is disabled or unavailable. Configure it in App Management.",
    "common_a.appPresentation.notGranted":
      "Data access has not been granted yet. Configure it in App Management.",
    "common_a.appPresentation.noActiveConnection":
      "No active data connection. Configure it in App Management.",

    // application-transport.ts
    "common_a.transport.desktopRequired":
      "This action requires the desktop app.",
    "common_a.transport.invalidDownloadTicket":
      "Invalid file download ticket.",
    "common_a.transport.invalidRequest": "Invalid request format.",
    "common_a.transport.requestCancelledNoRollback":
      "Request cancelled; submitted actions will not be rolled back.",
    "common_a.transport.identitySwitching":
      "Switching account. Please try again shortly.",
    "common_a.transport.requestCancelled": "Request cancelled",
    "common_a.transport.identitySwitchedDiscarded":
      "Account switched; previous response discarded.",
    "common_a.transport.windowContractMismatch":
      "Window response does not match the expected contract.",
    "common_a.transport.appUnavailable":
      "Application is temporarily unavailable.",

    // auto-sandbox-policy.ts
    "common_a.sandbox.requestFailed":
      "Request failed. Please try again later.",
    "common_a.sandbox.readStatusFailed":
      "Failed to load cloud sandbox status.",
    "common_a.sandbox.autoEnableFailed":
      "Failed to automatically enable cloud sandbox.",

    // browser-connector.ts
    "common_a.browserConnector.notConnectedTitle": "Not connected",
    "common_a.browserConnector.notConnectedDesc":
      "Open Morphz from the browser toolbar to connect this chat.",
    "common_a.browserConnector.pausedTitle": "Connection paused",
    "common_a.browserConnector.pausedDesc":
      "Verify your current account and conversation, then reconnect from the browser toolbar.",
    "common_a.browserConnector.reconnectingTitle": "Reconnecting",
    "common_a.browserConnector.reconnectingDesc":
      "Task progress will be checked after reconnecting. Submitted actions are never automatically resent.",
    "common_a.browserConnector.workspaceUnavailable":
      "Workspace is temporarily unavailable.",
    "common_a.browserConnector.disconnectAll":
      "Disconnect all workspaces in this browser",
    "common_a.browserConnector.disconnectAndClose": "Disconnect and close",
    "common_a.browserConnector.connectedTitle": "Browser workspace connected",
    "common_a.browserConnector.connectedMultipleDesc":
      "This pinned tab connects workspaces for {count} conversations. Disconnecting stops web control for all of them.",
    "common_a.browserConnector.connectedProfileDesc":
      "You can close the chat tab. Restarting the browser restores the most recent workspace. Close this pinned tab to disconnect.",
    "common_a.browserConnector.connectedSingleDesc":
      "You can close the chat tab. Keep this tab open so Morphz can keep accessing this conversation's workspace and authorized sites.",
    "common_a.browserConnector.interruptedTitle": "Connection interrupted",
    "common_a.browserConnector.interruptedDesc":
      "Waiting for the current execution node to reconnect.",
    "common_a.browserConnector.disconnectingTitle": "Disconnecting workspace",
    "common_a.browserConnector.disconnectingDesc":
      "Waiting for in-progress actions to finish…",

    // browser-extension.ts
    "common_a.browserExtension.copiedNotice": "{address} copied",
    "common_a.browserExtension.copied": "Copied",
    "common_a.browserExtension.manualCopyNotice":
      "Please copy the selected address manually.",
    "common_a.browserExtension.manualCopy": "Copy manually",
    "common_a.browserExtension.copy": "Copy",

    // browser-file-preview.ts
    "common_a.browserPreview.openInOriginalBrowser":
      "Please open this in the original browser where the file was saved.",
    "common_a.browserPreview.fileMissing":
      "The file is no longer in this browser's workspace.",
    "common_a.browserPreview.currentBrowser": "Current browser",

    // client.ts
    "common_a.client.invalidReferenceSource":
      "The referenced item is not a readable source. Please choose another source.",
    "common_a.client.requireUnifiedSession":
      "Messages must be sent through the unified session.",
    "common_a.client.invalidOrganizeParams":
      "Invalid organization parameters. Content was not changed.",
    "common_a.client.contentNotOrganizable":
      "Selected content cannot be organized right now. Directory was not changed.",
    "common_a.client.selectTargetProject": "Please select a target project.",
    "common_a.client.unsupportedTaskInitialState":
      "This task includes an unsupported initial state or link; task was not created.",
    "common_a.client.taskVersionChanged":
      "Task version has changed. Please refresh and try again.",
    "common_a.client.useTaskExecutionAction":
      "Use task execution actions to adjust execution runs; task was not saved.",
    "common_a.client.unsupportedTaskSchedule":
      "This change involves an unsupported task schedule; task was not saved.",
    "common_a.client.taskPriorityByOrder":
      "Task priority is determined by list order. Please reorder the list.",
    "common_a.client.candidateRequiresAgent":
      "Candidates must be submitted by an Agent bound to a real generation input; direct client submission was blocked.",
    "common_a.client.scriptCatalogMismatch":
      "Script catalog does not match the selected script. Action was not executed.",
    "common_a.client.workspaceUnavailable":
      "The original workspace is unavailable or access is denied.",
    "common_a.client.opNotSupported":
      "\"{op}\" is not yet connected to the new data model; nothing was written to the legacy store.",
    "common_a.client.directoryUpdatedRetry":
      "Directory updated while loading. Please try again.",
    "common_a.client.conversationUpdatedRetry":
      "Conversation updated while loading. Please try again.",
    "common_a.client.cloudWakingRetry":
      "Cloud workspace is waking up. Retrying automatically…",
    "common_a.client.appDataLoadFailed":
      "Unable to load application data right now. Please try again.",
    "common_a.client.identityChangedScriptNotRead":
      "Account changed. Script was not loaded.",
    "common_a.client.identityOrScopeChangedScriptNotRead":
      "Account or access scope changed. Script was not loaded.",
    "common_a.client.scriptCatalogOutOfSync":
      "Script catalog is out of sync with the app source. Please refresh and try again.",
    "common_a.client.appNotReady":
      "Application is not ready yet. Please try again shortly.",
    "common_a.client.loginChangedReaddFile":
      "Your session changed. Please add the file again.",
    "common_a.client.identitySwitchedFileNotSent":
      "Account switched. File was not sent.",
    "common_a.client.importCommittedRefreshFailed":
      "Import submitted, but the library has not refreshed yet; please retry the same file.",
    "common_a.client.identitySwitchedImportUnconfirmed":
      "Account switched. Import result is not yet confirmed.",
    "common_a.client.invalidSpeechResponse": "Invalid speech response format.",
    "common_a.client.identityChangedTaskTrace":
      "Account changed. Unable to load task execution trace.",
    "common_a.client.identityChangedTaskResponses":
      "Account changed. Unable to load task collaboration feed.",
    "common_a.client.projectOverviewUnavailable":
      "Project overview is temporarily unavailable. Please try again shortly.",
    "common_a.client.projectAppLinksUnavailable":
      "Linked apps for this project are temporarily unavailable. Please try again shortly.",
    "common_a.client.connectionUnavailable":
      "Connection is temporarily unavailable. Please try again shortly.",
    "common_a.client.contentCatalogUnavailable":
      "Library directory is temporarily unavailable. Please try again shortly.",
    "common_a.client.identityChangedResearch":
      "Account changed. Please search again.",
    "common_a.client.identityOrScopeChangedResearch":
      "Account or access scope changed. Please search again.",
    "common_a.client.identityChangedReload": "Account changed. Please reload.",
    "common_a.client.identityOrScopeChangedReload":
      "Account or access scope changed. Please reload.",
    "common_a.client.unknownActor": "Unknown participant",

    // code-highlight.ts
    "common_a.codeHighlight.htmlPreview": "HTML preview",

    // cognitive-app-client.ts
    "common_a.cognitiveClient.requestCancelledNoRollback":
      "Request cancelled; submitted actions will not be rolled back.",
    "common_a.cognitiveClient.invalidRequest": "Invalid request format.",
    "common_a.cognitiveClient.responseContractMismatch":
      "Application response does not match the expected contract.",
    "common_a.cognitiveClient.invalidCatalogRequest":
      "Invalid catalog request format.",
    "common_a.cognitiveClient.catalogPagingContractMismatch":
      "Application catalog pagination does not match the expected contract.",
    "common_a.cognitiveClient.catalogOutOfBudget":
      "Application catalog exceeds the full-load limit. Use pagination or filtering.",

    // components/AppInlineBlocks.tsx
    "common_a.appInlineBlocks.label": "App cards",

    // components/ui/dialog.tsx
    "common_a.dialog.close": "Close",

    // composer-creation-model.ts
    "common_a.creation.scriptLabel": "Write a script",
    "common_a.creation.scriptApp": "Script Studio",
    "common_a.creation.taskLabel": "New task",
    "common_a.creation.taskApp": "Tasks",
    "common_a.creation.documentLabel": "Draft a document",
    "common_a.creation.documentApp": "Library",
    "common_a.creation.conflictBoundApp":
      "This input is linked to an app or source item. Handle the current draft before starting a new one. Your draft is preserved.",
    "common_a.creation.conflictPendingContent":
      "There is unsent content or an intent in the composer. Handle the current draft before starting a new one. Your draft is preserved.",
    "common_a.creation.defaultPrompt":
      "Please use \"{intent}\" in \"{application}\" to help me prepare new content.",
    "common_a.creation.invalidIntent":
      "Invalid creation intent. Your draft is preserved.",
    "common_a.creation.conflictDedicatedWork":
      "This input is linked to dedicated work. Handle the current draft before starting a new one. Your draft is preserved.",

    // composer-drafts.ts
    "common_a.composerDrafts.conflictDedicated":
      "The target input already has a dedicated request. Handle it first; your existing input is preserved.",
    "common_a.composerDrafts.tooLong":
      "Appending would exceed 30,000 characters. Please shorten the text; your existing input is preserved.",

    // composer-execution-files.ts
    "common_a.executionFiles.loginChangedRepickFolder":
      "Your session changed. Please select the local folder again.",
    "common_a.executionFiles.browserWorkspace": "Browser workspace",
    "common_a.executionFiles.unreadableDroppedFolder":
      "Unable to read the dropped folder. Please select it again.",
    "common_a.executionFiles.desktopFileUnavailable":
      "Local file connection is unavailable. Reopen Morphz Desktop and try again.",
    "common_a.executionFiles.browserCannotStage":
      "This browser cannot stage local files.",
    "common_a.executionFiles.loginChangedFilesKept":
      "Your session changed. Your files were kept.",
    "common_a.executionFiles.loginChangedRetry":
      "Your session changed. Please try again.",

    // composer-settings-summary.ts
    "common_a.composerSettings.unconfiguredModel": "No model configured",

    // conflict-diff.ts
    "common_a.conflictDiff.view": "View: {value}",
    "common_a.conflictDiff.layoutTable": "Table",
    "common_a.conflictDiff.layoutForm": "Form",
    "common_a.conflictDiff.layoutReport": "Report",
    "common_a.conflictDiff.description": "Description: {value}",
    "common_a.conflictDiff.none": "None",
    "common_a.conflictDiff.fields": "Fields: {value}",
    "common_a.conflictDiff.requiredSuffix": ", required",
    "common_a.conflictDiff.yes": "Yes",
    "common_a.conflictDiff.no": "No",
    "common_a.conflictDiff.row": "Row {index}: {pairs}",
    "common_a.conflictDiff.execPlanned": "Planned",
    "common_a.conflictDiff.execActive": "In progress",
    "common_a.conflictDiff.execWaiting": "Waiting",
    "common_a.conflictDiff.execCompleted": "Completed",
    "common_a.conflictDiff.execCancelled": "Cancelled",
    "common_a.conflictDiff.status": "Status: {value}",
    "common_a.conflictDiff.assignee": "Assignee: {value}",
    "common_a.conflictDiff.unassigned": "Unassigned",
    "common_a.conflictDiff.dueDate": "Due date: {value}",
    "common_a.conflictDiff.unset": "Not set",
    "common_a.conflictDiff.model": "Model: {value}",
    "common_a.conflictDiff.imageAsset": "Image asset: {assetId}\nDescription: {alt}",
    "common_a.conflictDiff.website": "URL: {url}\nDescription: {description}",

    // core-surface-applications.ts
    "common_a.coreSurface.dialogueTitle": "Chat",
    "common_a.coreSurface.dialogueDescription":
      "Chat with Morphz and switch conversations.",
    "common_a.coreSurface.inboxTitle": "Tasks",
    "common_a.coreSurface.inboxDescription":
      "View pending, awaiting approval, and in-progress tasks.",
    "common_a.coreSurface.contentTitle": "Library",
    "common_a.coreSurface.projectsTitle": "Projects",
    "common_a.coreSurface.projectsDescription":
      "Manage workspace projects and project chats.",

    // edge-pairing-commands.ts
    "common_a.edgePairing.validTenMinutes": "Valid for 10 minutes",
    "common_a.edgePairing.expired": "Pairing code expired",
    "common_a.edgePairing.expiresIn": "Expires in {time}",
  },
});
