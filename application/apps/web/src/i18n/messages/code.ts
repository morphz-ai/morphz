import { defineMessages } from "../types.js";

export const codeMessages = defineMessages({
  zh: {
    // Shared
    "code.common.cancel": "取消",
    "code.common.processing": "处理中…",
    "code.common.loading": "读取中…",
    "code.common.loadingShort": "加载中…",
    "code.common.loadingAlt": "载入中…",
    "code.common.loadMore": "加载更多",
    "code.common.choosing": "选择中…",
    "code.common.newProject": "新建项目",
    "code.common.projectName": "项目名称",
    "code.common.advancedOptions": "高级选项",
    "code.common.isolatedContext": "使用独立上下文",
    "code.common.isolatedContextHint":
      "默认与主对话共享上下文；仅在需要隔离记忆与版本线时开启。",
    "code.common.nonGitDir": "非 Git 目录",
    "code.common.exitCode": "退出码 {code}",
    "code.common.listSeparator": "、",
    "code.common.copied": "已复制",
    "code.common.me": "我",
    "code.common.addDirectory": "添加目录",
    "code.common.addProject": "添加项目",
    "code.common.addProjectToCode": "添加项目到 Code",
    "code.common.review": "审阅",

    // Operation categories (code-work.ts)
    "code.op.all": "全部",
    "code.op.write": "写入",
    "code.op.read": "查阅",
    "code.op.command": "命令",
    "code.op.other": "其他",

    // CodeInspectorContribution
    "code.inspectorContribution.label": "工作区",
    "code.inspectorContribution.tooltip": "查看当前工作区变更与文件树",

    // CodeAddProjectDialog & CodeProjectPickerList
    "code.picker.ariaLabel": "选择已有项目",
    "code.picker.emptyTitle": "还没有可用项目",
    "code.picker.emptyDescription": "请切换为「新建项目」快速创建并加入 Code。",
    "code.picker.searchAria": "搜索已有项目",
    "code.picker.searchPlaceholder": "搜索项目名称…",
    "code.picker.noMatch": "没有找到匹配「{query}」的项目。",
    "code.picker.dirMeta": "目录：{names}",
    "code.picker.createdMeta": "创建于 {date} · #{id}",
    "code.picker.badgeIsolated": "独立",
    "code.picker.badgeInCode": "已在 Code",
    "code.picker.badgeGrants": "已挂 {count} 目录",
    "code.addProject.errorPickLocalDir": "选择本机目录失败。",
    "code.addProject.errorSelectExisting": "请选择要添加到 Code 的已有项目。",
    "code.addProject.errorSubmit": "添加到 Code 失败。",
    "code.addProject.description":
      "新建项目或直接接入已有项目，随时在工作区里增删本地目录。",
    "code.addProject.modeAria": "添加方式",
    "code.addProject.modeExisting": "已有项目",
    "code.addProject.titlePlaceholder": "输入项目名称，选目录后自动填充",
    "code.addProject.workDirOptional": "工作目录（可选）",
    "code.addProject.continueAdding": "继续添加",
    "code.addProject.chooseLocalDirTitle": "选择本地代码目录",
    "code.addProject.chooseLocalDirHint": "支持一次多选，也可创建后再添加",
    "code.addProject.chooseDirEllipsis": "选择目录…",
    "code.addProject.selectedDirsAria": "已选工作目录",
    "code.addProject.removeDirAria": "移除目录 {name}",
    "code.addProject.submitCreate": "创建并打开",
    "code.addProject.submitOpenExisting": "在 Code 中打开",

    // CodeInspectorPanel
    "code.inspector.errorReadDir": "读取目录失败。",
    "code.inspector.unavailableTitle": "工作区暂不可用",
    "code.inspector.unavailableDescription":
      "当前会话所在节点或客户端环境暂不支持直接浏览工作区文件与变更。",
    "code.inspector.emptyProjectTitle": "项目尚未配置代码目录",
    "code.inspector.emptyCodeTitle": "尚未添加代码项目",
    "code.inspector.emptyProjectDescription":
      "为当前项目添加一个或多个本地目录后，即可在右侧查看 Git 变更、文件树，并直接在主画布审阅 Diff。",
    "code.inspector.emptyCodeDescription":
      "新建或关联已有项目并绑定本机目录后，即可在右侧查看 Git 变更、文件树与分支。",
    "code.inspector.addProjectDir": "添加项目目录",
    "code.inspector.emptyDir": "空目录",
    "code.inspector.touchedByThread": "当前线程改动过",
    "code.inspector.switchGrantAria": "切换授权工作区",
    "code.inspector.refreshAria": "刷新工作区状态",
    "code.inspector.tabChanges": "变更 ({count})",
    "code.inspector.tabFiles": "文件",
    "code.inspector.notGitTitle": "当前目录不是 Git 仓库",
    "code.inspector.notGitDescription":
      "无 Git 仓库状态。你可以切换到「文件」页签直接浏览和轻编辑工作区文件。",
    "code.inspector.viewFileTree": "查看文件树",
    "code.inspector.filterAria": "变更筛选",
    "code.inspector.filterAll": "全部变更",
    "code.inspector.filterThreadTitle": "仅显示当前线程触及的文件",
    "code.inspector.filterThreadDisabledTitle": "选中一条线程后可按线程过滤",
    "code.inspector.filterThread": "当前线程",
    "code.inspector.filterTurn": "本轮变更",
    "code.inspector.clearFilter": "清除筛选",
    "code.inspector.reviewedProgress": "已审阅 {reviewed}/{total}",
    "code.inspector.turnDiffLoading": "正在加载本轮变更清单…",
    "code.inspector.turnDiffEmpty": "当前轮次没有文件快照变更。",
    "code.inspector.checkingChanges": "正在检查工作区变更…",
    "code.inspector.threadNoChanges": "当前线程尚未直接改动文件。",
    "code.inspector.cleanWorkspace": "工作区干净，暂无未提交变更。",
    "code.inspector.markReviewedAria": "标记已审阅 {path}",
    "code.inspector.loadMoreChanges": "加载更多变更",

    // CodePayload
    "code.payload.lineDiffAria": "行级变更对比",
    "code.payload.lineDiffTitle": "行级对比",
    "code.payload.beforeTitle": "− 替换前",
    "code.payload.beforeAria": "替换前",
    "code.payload.afterTitle": "＋ 写入内容",
    "code.payload.afterAria": "写入内容",
    "code.payload.emptyFile": "（空文件）",
    "code.payload.deleted": "（删除）",
    "code.payload.rawText": "原始文本",
    "code.payload.noTextOutput": "无文本输出",
    "code.payload.failedCommandTitle": "失败命令（退出码 {exitCode}）",
    "code.payload.failedCommandQuote":
      "命令 `{command}` 退出码 {exitCode}：\n{snippet}",
    "code.payload.askAgentFix": "让 Agent 修复",
    "code.payload.arguments": "调用参数",
    "code.payload.result": "执行结果",

    // CodeRewindDialog
    "code.rewind.modeTitleFork": "从此步分叉到新 Worktree",
    "code.rewind.modeTitleFilesOnly": "仅回滚工作区文件",
    "code.rewind.modeTitleDual": "回滚到此步前",
    "code.rewind.errorUnavailable": "当前无法执行该操作。",
    "code.rewind.errorFailed": "执行回滚失败。",
    "code.rewind.targetTurn": "目标轮次：{turn}",
    "code.rewind.modifiedFiles": "修改 {count} 个文件",
    "code.rewind.modeGroupAria": "回滚方式",
    "code.rewind.modeDual": "回滚认知与文件",
    "code.rewind.modeFork": "从此步分叉",
    "code.rewind.modeFilesOnly": "仅回滚文件",
    "code.rewind.conflictTitle": "检测到并发或后续改动，已锁定原地覆盖",
    "code.rewind.conflictBody":
      "同一目录在当前轮次之后存在其他线程写入或运行中的任务，原地回滚会覆盖其它工作。请改用「从此步分叉」，在新 Worktree 与独立上下文中继续。",
    "code.rewind.conflictRunning": "运行中",
    "code.rewind.conflictModified": "已修改文件",
    "code.rewind.cognitiveUnavailableTitle": "认知版本不可用",
    "code.rewind.cognitiveUnavailableFallback":
      "该轮次已超出认知版本保留窗口，仅支持回滚文件快照。",
    "code.rewind.notGitTitle": "当前目录不是 Git 仓库",
    "code.rewind.notGitBody": "本次回滚仅还原智能体认知记忆，不会改动磁盘文件。",
    "code.rewind.backupNoticeTitle": "回滚前自动保存安全备份",
    "code.rewind.backupNoticeBody":
      "回滚后可在顶部点击「撤销回滚」，一键恢复回滚前的文件与对话。",
    "code.rewind.forkBranchLabel": "分叉分支名",
    "code.rewind.forkBranchPlaceholder": "例如 feat/fork-step-1",
    "code.rewind.forkDestLabel": "目标目录（可选绝对路径）",
    "code.rewind.forkDestPlaceholder": "留空则放在默认 Worktrees 目录",
    "code.rewind.submitFork": "创建分叉 Worktree",
    "code.rewind.submitFilesOnly": "恢复工作区文件",
    "code.rewind.submitDual": "确认回滚到此步前",

    // CodeSidebarList
    "code.sidebar.ariaLabel": "Code 工作区",
    "code.sidebar.unsupported": "当前连接节点暂不支持浏览本机目录。",
    "code.sidebar.promoteError": "关联项目失败。",
    "code.sidebar.addDirForProjectAria": "为 {title} 添加目录",
    "code.sidebar.removeFromCodeAria": "从 Code 移除 {title}",
    "code.sidebar.removeFromCode": "从 Code 移除",
    "code.sidebar.linkToProject": "关联到项目",
    "code.sidebar.linkShort": "关联",
    "code.sidebar.promoteDialogAria": "关联目录到项目",
    "code.sidebar.promoteDescription":
      "将本机目录升级为独立编程项目或并入已有项目，以便长期保留对话历史与工作区状态。",
    "code.sidebar.bindExisting": "绑定已有项目",
    "code.sidebar.projectNamePlaceholder": "输入项目名称",
    "code.sidebar.targetProject": "目标项目",
    "code.sidebar.selectTargetProjectAria": "选择目标项目",
    "code.sidebar.confirmPromote": "确认关联",

    // CodeSteps
    "code.steps.writeRequest": "写入请求",
    "code.steps.writeRequestHint": "不代表当前文件状态",
    "code.steps.replaceAll": "替换全部匹配项",
    "code.steps.truncated": "预览已截断，可从本轮执行记录查看详情。",
    "code.steps.sectionAria": "执行步骤",
    "code.steps.filterAria": "筛选执行步骤",
    "code.steps.readGroupSummary": "查阅了 {count} 项文件/检索操作",
    "code.steps.offline": "离线，无法更新执行步骤。",
    "code.steps.retry": "重试",
    "code.steps.loading": "正在读取执行步骤…",
    "code.steps.empty": "这轮暂无可显示的工具步骤。",
    "code.steps.loadEarlier": "查看更早步骤",
    "code.steps.readRequest": "读取调用参数",
    "code.steps.viewOutput": "查看输出",
    "code.steps.noOutput": "没有可读取的输出。",

    // CodeThreadStrip
    "code.threadStrip.ariaLabel": "并发执行线程",
    "code.threadStrip.overviewTitle": "查看并发线程总览",
    "code.threadStrip.overview": "总览",
    "code.threadStrip.empty": "暂无活动执行线程",
    "code.threadStrip.stepsCount": "{count}步",
    "code.threadStrip.expandTreeAria": "展开全部执行线程树",
    "code.threadStrip.runningCount": "{count} 运行",
    "code.threadStrip.waitingSuffix": " · {count} 待介入",
    "code.threadStrip.recentSuffix": " · {count} 近期",
    "code.threadStrip.earlier": "更早",
    "code.threadStrip.latestAria": "回到最新",
    "code.threadStrip.latest": "最新",
    "code.threadStrip.popoverAria": "线程总览",
    "code.threadStrip.activeHeading": "活动线程",
    "code.threadStrip.noRunning": "当前没有运行中的线程。",
    "code.threadStrip.recentHeading": "近期记录",

    // CodeView
    "code.view.noTextInput": "无文字输入",
    "code.view.replyInterrupted": "已中断",
    "code.view.replyIncomplete": "未完成",
    "code.view.replyStreaming": "输出中",
    "code.view.executionProcess": "执行过程",
    "code.view.followUpThread": "追问此线程",
    "code.view.hideRecords": "收起记录",
    "code.view.showRecords": "执行记录",
    "code.view.priorProgress": "此前进度 · {count}",
    "code.view.checkpointAria": "轮次检查点",
    "code.view.checkpointChangedFiles": "修改 {count} 文件",
    "code.view.checkpointNoChanges": "无工作区文件改动",
    "code.view.checkpointConflict": "存在并发改动",
    "code.view.undoing": "撤销中…",
    "code.view.undoRewind": "撤销回滚",
    "code.view.runVerifyTitle": "运行 {command}",
    "code.view.verifying": "验证中…",
    "code.view.switchVerifyAria": "切换验证命令",
    "code.view.verifyPassed": "通过",
    "code.view.verifyFailed": "未通过",
    "code.view.codingOnlyTitle": "仅显示编码记录",
    "code.view.codingOnly": "仅编码",
    "code.view.openGrantInTerminal": "在终端打开 {name}",
    "code.view.openTerminal": "打开终端",
    "code.view.terminal": "终端",
    "code.view.harnessReadyTitle": "已启用编码规范",
    "code.view.harnessReady": "编码模式",
    "code.view.verifyOutputAria": "验证输出",
    "code.view.verifyFailedExit": "未通过 · 退出码 {exitCode}",
    "code.view.previewUrlsAria": "本地预览地址",
    "code.view.previewUrl": "预览 {url}",
    "code.view.loadEarlierError": "无法读取更早消息，请重试。",
    "code.view.loadingConversation": "正在载入对话…",
    "code.view.emptyOverview": "从下方输入框开始，编程步骤与并发任务将在这里展开。",
    "code.view.emptyFocus": "从下方输入框开始，编程步骤将在这里展开。",
    "code.view.followUp": "追问",
    "code.view.enterThread": "进入线程",
    "code.view.cardSteps": "{count} 个步骤",
    "code.view.cardTouchedFiles": "{count} 次文件修改",
    "code.view.separateRecords": "未归入当前请求的记录 · {count}",

    // CodeWorkspacePane
    "code.pane.errorLoadContent": "加载工作区内容失败。",
    "code.pane.errorLoadMoreLines": "读取后续内容失败。",
    "code.pane.errorSaveFile": "保存文件失败，请刷新确认版本。",
    "code.pane.ariaLabel": "工作区审阅 {path}",
    "code.pane.backToStreamAria": "返回执行流",
    "code.pane.diffModeAria": "Diff 模式",
    "code.pane.diffModeTurn": "本轮",
    "code.pane.diffModeUncommitted": "未提交",
    "code.pane.diffModeBranch": "分支",
    "code.pane.switchToSplitAria": "切换分栏 Diff",
    "code.pane.switchToUnifiedAria": "切换统一 Diff",
    "code.pane.splitTitle": "分栏对比",
    "code.pane.unifiedTitle": "统一视图",
    "code.pane.markReviewedAria": "标记已审阅",
    "code.pane.reviewed": "已审阅",
    "code.pane.confirmRevertFile": "确认还原",
    "code.pane.revertFile": "还原文件",
    "code.pane.openFile": "打开文件",
    "code.pane.edit": "编辑",
    "code.pane.saving": "保存中…",
    "code.pane.save": "保存",
    "code.pane.closeAria": "关闭工作区面板",
    "code.pane.binaryDiff": "二进制文件不支持文本 Diff 预览。",
    "code.pane.emptyTurnDiff": "本轮未对该文件产生文本差异。",
    "code.pane.emptyBranchDiff": "相对基准分支暂无差异（或尚未发现基准分支）。",
    "code.pane.emptyUncommittedDiff": "当前工作区该文件暂无未提交差异。",
    "code.pane.diffTruncated": "Diff 过长，已按 256 KiB 安全预算截断显示。",
    "code.pane.markHunkReviewedAria": "标记第 {index} 块已审阅",
    "code.pane.hunkReviewed": "已阅",
    "code.pane.confirmRevertHunk": "确认撤销",
    "code.pane.revertHunk": "撤销此块",
    "code.pane.binaryPreview": "二进制文件不支持文本预览。",
    "code.pane.editFileAria": "编辑 {path}",
    "code.pane.fileTruncated": "文件较大，仅展示部分内容。",
    "code.pane.loadMoreLines": "加载更多行",

    // useCodeWorkspaceController
    "code.controller.removedProjectNamed":
      "已将项目「{title}」从 Code 移除（原项目与目录保留）。",
    "code.controller.removedProject":
      "已将项目从 Code 移除（原项目与目录保留）。",
    "code.controller.verifyCommandFailed":
      "验证命令失败（退出码 {exitCode}）：{command}",
    "code.controller.verifyRunError": "运行验证命令失败。",
    "code.controller.gitStatusError": "读取工作区状态失败。",
    "code.controller.loadMoreChangesError": "加载更多变更失败。",
    "code.controller.localDirUnsupported":
      "当前环境不支持本机目录选择，请在桌面端打开。",
    "code.controller.addedProjectDir": "已为项目添加工作目录。",
    "code.controller.addProjectDirError": "添加项目目录失败。",
    "code.controller.projectNameRequired": "请输入项目名称。",
    "code.controller.createdProject": "已创建项目「{title}」并加入 Code。",
    "code.controller.openedProjectInCode": "已在 Code 中打开项目「{title}」。",
    "code.controller.addedProjectToCode": "已将项目「{title}」添加到 Code。",
    "code.controller.promotedProject": "已将目录关联到项目「{title}」。",
    "code.controller.createdWorktree": "已创建 Worktree 分支 {branch}。",
    "code.controller.removedWorktree": "已删除指定 Worktree。",
    "code.controller.turnDiffError": "读取本轮文件变更失败。",
    "code.controller.rewindLabelDual": "认知与文件已回滚",
    "code.controller.rewindLabelFiles": "工作区文件已回滚",
    "code.controller.undoRewindNotice":
      "已撤销回滚，工作区与对话已恢复到回滚前状态。",
    "code.controller.revertedFile": "已还原文件 {path} 的未提交改动。",
    "code.controller.revertedHunk": "已撤销 {path} 第 #{index} 处代码块改动。",

    // Terminal
    "code.terminal.readUnavailable": "终端暂不可读取，请检查 Runtime 连接后重试。",
    "code.terminal.uncertainBlocked":
      "上次输入的提交结果待核对，已暂停后续输入；不会自动重发。",
    "code.terminal.errorReadCatalog": "无法读取终端会话。",
    "code.terminal.errorCursorStalled": "终端分页没有推进，请重新载入列表。",
    "code.terminal.errorLoadMore": "无法载入更多终端。",
    "code.terminal.errorReadScreen": "无法读取终端屏幕。",
    "code.terminal.pendingSwitchBlocked":
      "当前仍有未确认输入，请先核对并复制；切换不会重发这些文字。",
    "code.terminal.errorSaveSelection": "终端选择未保存。",
    "code.terminal.pendingNewBlocked":
      "当前仍有未确认输入，请先核对并复制，再新建终端。",
    "code.terminal.createdSelectionNotSaved":
      "终端已创建，选择未保存；点击核对新建，不会重复创建。",
    "code.terminal.createReceiptPending": "新建回执暂未确认，请点击加号核对。",
    "code.terminal.createReceiptUnconfirmed":
      "新建回执尚未确认；再次点击仅核对同一次新建。",
    "code.terminal.appAria": "Terminal 认知应用",
    "code.terminal.tabsAria": "终端会话",
    "code.terminal.fullAccessAria": "当前终端为完全访问，无工作区沙盒限制",
    "code.terminal.fullAccessTitle":
      "当前终端为完全访问，无工作区沙盒限制。权限详情见会话标签。",
    "code.terminal.olderOutput": "此前输出",
    "code.terminal.newerOutput": "较新输出",
    "code.terminal.latestScreenAria": "最新屏幕",
    "code.terminal.latestScreenTitle": "返回最新屏幕，恢复键盘输入",
    "code.terminal.copyAriaCopied": "已复制终端文本",
    "code.terminal.copyAriaFailed": "复制失败，点击重试",
    "code.terminal.copyAriaIdle": "复制当前屏幕文本",
    "code.terminal.newAriaOpening": "正在新建终端",
    "code.terminal.newAriaCheck": "核对新建终端",
    "code.terminal.newAriaIdle": "新终端",
    "code.terminal.newTitleOpening": "正在新建终端…",
    "code.terminal.newTitleCheck": "核对上一次新建，不重复创建",
    "code.terminal.refreshAria": "刷新终端",
    "code.terminal.refreshTitle": "重新核对终端，不执行命令",
    "code.terminal.createErrorNotice":
      "{error}　未发送 Agent 消息；核对使用原新建编号，不会重放命令。",
    "code.terminal.disconnectedNotice":
      "终端实时连接已断开，等待恢复或点击刷新核对。",
    "code.terminal.refreshCheck": "刷新核对",
    "code.terminal.scrollbackBanner":
      "正在回看历史输出（上翻 {lines} 行），键盘输入已暂停。",
    "code.terminal.jumpToBottom": "跳回底部",
    "code.terminal.pendingCopyFailed": "复制失败，重试",
    "code.terminal.pendingCopyIdle": "复制未确认输入",
    "code.terminal.acknowledgeReset": "已核对，清除并恢复输入",
    "code.terminal.readingScreen": "正在读取终端屏幕…",
    "code.terminal.emptySelect": "选择终端",
    "code.terminal.emptyOffline": "暂时无法连接终端",
    "code.terminal.emptyUnavailable": "终端会话暂不可用",
    "code.terminal.emptyConnecting": "正在连接终端…",
    "code.terminal.emptyReading": "正在读取终端会话…",
    "code.terminal.emptyNone": "还没有终端会话",
    "code.terminal.newTerminalButton": "新建终端",
    "code.terminal.loadingMore": "正在载入…",
    "code.terminal.loadMoreTerminals": "载入更多终端",

    // TerminalCanvas
    "code.terminal.inputAria": "终端输入",
    "code.terminal.screenAria": "真实终端屏幕",

    // terminal-context
    "code.terminal.contextActive": "终端 · 当前会话",
    "code.terminal.contextEmpty": "终端 · 未选择会话",
    "code.terminal.contextBoundDesc": "关联终端：{id}",
    "code.terminal.contextEmptyDesc": "新建或选择终端后，消息将关联同一会话。",

    // terminal-input
    "code.terminal.inputLeft":
      "已离开终端，未确认输入仍保留；请先核对并复制，不会在后台继续发送。",
    "code.terminal.inputInvalid":
      "输入过长或含无效字符，已停止发送；不会截断执行。",
    "code.terminal.inputUnconfirmed":
      "输入回执未确认，已停止后续输入。请核对终端；不会自动重发，待确认文字仍保留在本页。",

    // terminal-presentation
    "code.terminal.state.starting": "正在连接",
    "code.terminal.state.open": "会话已连接",
    "code.terminal.state.exited": "进程已退出",
    "code.terminal.state.closed": "会话已结束",
    "code.terminal.state.lost": "终端连接已丢失",
    "code.terminal.state.unknown": "连接状态待核对",
    "code.terminal.meta.cwd": "起始目录：{cwd}",
    "code.terminal.meta.shell": "Shell：{shell}",
    "code.terminal.meta.target": "执行节点：{target}",
    "code.terminal.meta.sandboxEnforced": "工作区沙盒",
    "code.terminal.meta.sandboxDisabled": "完全访问（无工作区沙盒限制）",
    "code.terminal.meta.sandboxUnknown": "沙盒状态待核对",
    "code.terminal.meta.networkAllowed": "允许",
    "code.terminal.meta.networkRestricted": "受限",
    "code.terminal.meta.accessAndNetwork": "{sandbox} · 网络{network}",
    "code.terminal.meta.exitCode": "退出码：{code}",
    "code.terminal.notice.offline":
      "应用连接中断，终端暂时只读；未确认的命令不会重发。",
    "code.terminal.notice.error": "{error} 现有会话不会被重新执行。",
    "code.terminal.notice.exitCode": "（退出码 {code}）",
    "code.terminal.notice.lastScreen": "显示最后屏幕；",
    "code.terminal.notice.ended":
      "{state}{exit}。{lastScreen}旧命令不会自动重发。",
    "code.terminal.notice.disconnected":
      "终端未连接，当前只读；旧命令不会自动重发。",
    "code.terminal.notice.inputUnsupported":
      "当前终端只读：Runtime 尚未提供键盘输入能力。",
  },
  en: {
    // Shared
    "code.common.cancel": "Cancel",
    "code.common.processing": "Processing…",
    "code.common.loading": "Loading…",
    "code.common.loadingShort": "Loading…",
    "code.common.loadingAlt": "Loading…",
    "code.common.loadMore": "Load more",
    "code.common.choosing": "Selecting…",
    "code.common.newProject": "New project",
    "code.common.projectName": "Project name",
    "code.common.advancedOptions": "Advanced options",
    "code.common.isolatedContext": "Use isolated context",
    "code.common.isolatedContextHint":
      "Shares context with the main chat by default. Enable only when isolated memory and version history are needed.",
    "code.common.nonGitDir": "Not a Git repo",
    "code.common.exitCode": "Exit code {code}",
    "code.common.listSeparator": ", ",
    "code.common.copied": "Copied",
    "code.common.me": "Me",
    "code.common.addDirectory": "Add folder",
    "code.common.addProject": "Add project",
    "code.common.addProjectToCode": "Add project to Code",
    "code.common.review": "Review",

    // Operation categories (code-work.ts)
    "code.op.all": "All",
    "code.op.write": "Write",
    "code.op.read": "Read",
    "code.op.command": "Command",
    "code.op.other": "Other",

    // CodeInspectorContribution
    "code.inspectorContribution.label": "Workspace",
    "code.inspectorContribution.tooltip":
      "View workspace changes and file tree",

    // CodeAddProjectDialog & CodeProjectPickerList
    "code.picker.ariaLabel": "Select existing project",
    "code.picker.emptyTitle": "No available projects yet",
    "code.picker.emptyDescription":
      "Switch to \"New project\" to quickly create one and add it to Code.",
    "code.picker.searchAria": "Search existing projects",
    "code.picker.searchPlaceholder": "Search project name…",
    "code.picker.noMatch": "No projects match \"{query}\".",
    "code.picker.dirMeta": "Folders: {names}",
    "code.picker.createdMeta": "Created {date} · #{id}",
    "code.picker.badgeIsolated": "Isolated",
    "code.picker.badgeInCode": "In Code",
    "code.picker.badgeGrants": "{count} folders",
    "code.addProject.errorPickLocalDir": "Failed to select local folder.",
    "code.addProject.errorSelectExisting":
      "Select an existing project to add to Code.",
    "code.addProject.errorSubmit": "Failed to add project to Code.",
    "code.addProject.description":
      "Create a new project or connect an existing one, and manage local folders anytime in the workspace.",
    "code.addProject.modeAria": "Add mode",
    "code.addProject.modeExisting": "Existing project",
    "code.addProject.titlePlaceholder":
      "Enter project name (auto-filled after picking a folder)",
    "code.addProject.workDirOptional": "Working folders (optional)",
    "code.addProject.continueAdding": "Add more",
    "code.addProject.chooseLocalDirTitle": "Select local code folders",
    "code.addProject.chooseLocalDirHint":
      "Multi-select supported, or add later after creating",
    "code.addProject.chooseDirEllipsis": "Choose folder…",
    "code.addProject.selectedDirsAria": "Selected working folders",
    "code.addProject.removeDirAria": "Remove folder {name}",
    "code.addProject.submitCreate": "Create & open",
    "code.addProject.submitOpenExisting": "Open in Code",

    // CodeInspectorPanel
    "code.inspector.errorReadDir": "Failed to read folder.",
    "code.inspector.unavailableTitle": "Workspace unavailable",
    "code.inspector.unavailableDescription":
      "The current session node or client environment does not support browsing workspace files and changes directly.",
    "code.inspector.emptyProjectTitle": "No code folders configured",
    "code.inspector.emptyCodeTitle": "No code projects added yet",
    "code.inspector.emptyProjectDescription":
      "Add one or more local folders to this project to view Git changes, browse files, and review diffs right here.",
    "code.inspector.emptyCodeDescription":
      "Create or link an existing project with a local folder to view Git changes, files, and branches.",
    "code.inspector.addProjectDir": "Add project folder",
    "code.inspector.emptyDir": "Empty folder",
    "code.inspector.touchedByThread": "Modified in current thread",
    "code.inspector.switchGrantAria": "Switch authorized workspace",
    "code.inspector.refreshAria": "Refresh workspace status",
    "code.inspector.tabChanges": "Changes ({count})",
    "code.inspector.tabFiles": "Files",
    "code.inspector.notGitTitle": "Not a Git repository",
    "code.inspector.notGitDescription":
      "No Git status available. Switch to the \"Files\" tab to browse and edit workspace files.",
    "code.inspector.viewFileTree": "Browse files",
    "code.inspector.filterAria": "Filter changes",
    "code.inspector.filterAll": "All changes",
    "code.inspector.filterThreadTitle":
      "Show only files touched by the current thread",
    "code.inspector.filterThreadDisabledTitle":
      "Select a thread to filter by thread",
    "code.inspector.filterThread": "Current thread",
    "code.inspector.filterTurn": "This turn",
    "code.inspector.clearFilter": "Clear filter",
    "code.inspector.reviewedProgress": "Reviewed {reviewed}/{total}",
    "code.inspector.turnDiffLoading": "Loading turn changes…",
    "code.inspector.turnDiffEmpty": "No file snapshot changes in this turn.",
    "code.inspector.checkingChanges": "Checking workspace changes…",
    "code.inspector.threadNoChanges":
      "The current thread has not modified any files yet.",
    "code.inspector.cleanWorkspace": "Workspace is clean. No uncommitted changes.",
    "code.inspector.markReviewedAria": "Mark {path} as reviewed",
    "code.inspector.loadMoreChanges": "Load more changes",

    // CodePayload
    "code.payload.lineDiffAria": "Line-by-line diff",
    "code.payload.lineDiffTitle": "Line diff",
    "code.payload.beforeTitle": "− Before",
    "code.payload.beforeAria": "Before",
    "code.payload.afterTitle": "+ After",
    "code.payload.afterAria": "After",
    "code.payload.emptyFile": "(empty file)",
    "code.payload.deleted": "(deleted)",
    "code.payload.rawText": "Raw text",
    "code.payload.noTextOutput": "No text output",
    "code.payload.failedCommandTitle": "Failed command (exit code {exitCode})",
    "code.payload.failedCommandQuote":
      "Command `{command}` exited with code {exitCode}:\n{snippet}",
    "code.payload.askAgentFix": "Ask Agent to fix",
    "code.payload.arguments": "Arguments",
    "code.payload.result": "Result",

    // CodeRewindDialog
    "code.rewind.modeTitleFork": "Fork from this step to a new worktree",
    "code.rewind.modeTitleFilesOnly": "Revert workspace files only",
    "code.rewind.modeTitleDual": "Rewind to before this step",
    "code.rewind.errorUnavailable": "This action cannot be performed right now.",
    "code.rewind.errorFailed": "Failed to execute rewind.",
    "code.rewind.targetTurn": "Target turn: {turn}",
    "code.rewind.modifiedFiles": "{count} files changed",
    "code.rewind.modeGroupAria": "Rewind mode",
    "code.rewind.modeDual": "Rewind memory & files",
    "code.rewind.modeFork": "Fork from step",
    "code.rewind.modeFilesOnly": "Files only",
    "code.rewind.conflictTitle":
      "Concurrent or subsequent changes detected; in-place overwrite locked",
    "code.rewind.conflictBody":
      "Other threads wrote to or are still running in this folder after this turn. Rewinding in place would overwrite other work. Use \"Fork from step\" instead to continue in a new worktree with isolated context.",
    "code.rewind.conflictRunning": "Running",
    "code.rewind.conflictModified": "Modified files",
    "code.rewind.cognitiveUnavailableTitle": "Cognitive snapshot unavailable",
    "code.rewind.cognitiveUnavailableFallback":
      "This turn is outside the cognitive snapshot retention window. Only file snapshots can be reverted.",
    "code.rewind.notGitTitle": "Not a Git repository",
    "code.rewind.notGitBody":
      "This rewind restores Agent memory only and will not change files on disk.",
    "code.rewind.backupNoticeTitle": "Safety backup saved before rewind",
    "code.rewind.backupNoticeBody":
      "Click \"Undo rewind\" in the top bar afterwards to restore files and chat in one step.",
    "code.rewind.forkBranchLabel": "Fork branch name",
    "code.rewind.forkBranchPlaceholder": "e.g. feat/fork-step-1",
    "code.rewind.forkDestLabel": "Target folder (optional absolute path)",
    "code.rewind.forkDestPlaceholder":
      "Leave blank to use default Worktrees folder",
    "code.rewind.submitFork": "Create fork worktree",
    "code.rewind.submitFilesOnly": "Restore workspace files",
    "code.rewind.submitDual": "Confirm rewind",

    // CodeSidebarList
    "code.sidebar.ariaLabel": "Code workspaces",
    "code.sidebar.unsupported":
      "The connected node does not support browsing local folders.",
    "code.sidebar.promoteError": "Failed to link project.",
    "code.sidebar.addDirForProjectAria": "Add folder to {title}",
    "code.sidebar.removeFromCodeAria": "Remove {title} from Code",
    "code.sidebar.removeFromCode": "Remove from Code",
    "code.sidebar.linkToProject": "Link to project",
    "code.sidebar.linkShort": "Link",
    "code.sidebar.promoteDialogAria": "Link folder to project",
    "code.sidebar.promoteDescription":
      "Promote this local folder into a standalone coding project or attach it to an existing project to keep chat history and workspace state.",
    "code.sidebar.bindExisting": "Bind existing project",
    "code.sidebar.projectNamePlaceholder": "Enter project name",
    "code.sidebar.targetProject": "Target project",
    "code.sidebar.selectTargetProjectAria": "Select target project",
    "code.sidebar.confirmPromote": "Confirm link",

    // CodeSteps
    "code.steps.writeRequest": "Write request",
    "code.steps.writeRequestHint": "Does not reflect current file state",
    "code.steps.replaceAll": "Replace all occurrences",
    "code.steps.truncated":
      "Preview truncated. Open the turn execution record for full details.",
    "code.steps.sectionAria": "Execution steps",
    "code.steps.filterAria": "Filter execution steps",
    "code.steps.readGroupSummary": "Read/searched {count} items",
    "code.steps.offline": "Offline. Cannot update execution steps.",
    "code.steps.retry": "Retry",
    "code.steps.loading": "Loading execution steps…",
    "code.steps.empty": "No tool steps to display for this turn.",
    "code.steps.loadEarlier": "View earlier steps",
    "code.steps.readRequest": "Load arguments",
    "code.steps.viewOutput": "View output",
    "code.steps.noOutput": "No output available to read.",

    // CodeThreadStrip
    "code.threadStrip.ariaLabel": "Concurrent execution threads",
    "code.threadStrip.overviewTitle": "View concurrent thread overview",
    "code.threadStrip.overview": "Overview",
    "code.threadStrip.empty": "No active execution threads",
    "code.threadStrip.stepsCount": "{count} steps",
    "code.threadStrip.expandTreeAria": "Expand full execution thread tree",
    "code.threadStrip.runningCount": "{count} running",
    "code.threadStrip.waitingSuffix": " · {count} waiting",
    "code.threadStrip.recentSuffix": " · {count} recent",
    "code.threadStrip.earlier": "Earlier",
    "code.threadStrip.latestAria": "Jump to latest",
    "code.threadStrip.latest": "Latest",
    "code.threadStrip.popoverAria": "Thread overview",
    "code.threadStrip.activeHeading": "Active threads",
    "code.threadStrip.noRunning": "No threads are currently running.",
    "code.threadStrip.recentHeading": "Recent",

    // CodeView
    "code.view.noTextInput": "No text input",
    "code.view.replyInterrupted": "Interrupted",
    "code.view.replyIncomplete": "Incomplete",
    "code.view.replyStreaming": "Streaming",
    "code.view.executionProcess": "Execution",
    "code.view.followUpThread": "Follow up",
    "code.view.hideRecords": "Hide record",
    "code.view.showRecords": "Execution record",
    "code.view.priorProgress": "Earlier progress · {count}",
    "code.view.checkpointAria": "Turn checkpoint",
    "code.view.checkpointChangedFiles": "{count} files changed",
    "code.view.checkpointNoChanges": "No workspace file changes",
    "code.view.checkpointConflict": "Concurrent changes",
    "code.view.undoing": "Undoing…",
    "code.view.undoRewind": "Undo rewind",
    "code.view.runVerifyTitle": "Run {command}",
    "code.view.verifying": "Verifying…",
    "code.view.switchVerifyAria": "Switch verification command",
    "code.view.verifyPassed": "Passed",
    "code.view.verifyFailed": "Failed",
    "code.view.codingOnlyTitle": "Show coding records only",
    "code.view.codingOnly": "Code only",
    "code.view.openGrantInTerminal": "Open {name} in terminal",
    "code.view.openTerminal": "Open terminal",
    "code.view.terminal": "Terminal",
    "code.view.harnessReadyTitle": "Coding conventions enabled",
    "code.view.harnessReady": "Code mode",
    "code.view.verifyOutputAria": "Verification output",
    "code.view.verifyFailedExit": "Failed · Exit code {exitCode}",
    "code.view.previewUrlsAria": "Local preview URLs",
    "code.view.previewUrl": "Preview {url}",
    "code.view.loadEarlierError":
      "Unable to load earlier messages. Please retry.",
    "code.view.loadingConversation": "Loading chat…",
    "code.view.emptyOverview":
      "Start below to see coding steps and concurrent tasks unfold here.",
    "code.view.emptyFocus":
      "Start below to see coding steps unfold here.",
    "code.view.followUp": "Follow up",
    "code.view.enterThread": "Open thread",
    "code.view.cardSteps": "{count} steps",
    "code.view.cardTouchedFiles": "{count} file edits",
    "code.view.separateRecords": "Unassigned records · {count}",

    // CodeWorkspacePane
    "code.pane.errorLoadContent": "Failed to load workspace content.",
    "code.pane.errorLoadMoreLines": "Failed to load more lines.",
    "code.pane.errorSaveFile":
      "Failed to save file. Refresh to verify the latest version.",
    "code.pane.ariaLabel": "Workspace review {path}",
    "code.pane.backToStreamAria": "Back to stream",
    "code.pane.diffModeAria": "Diff mode",
    "code.pane.diffModeTurn": "Turn",
    "code.pane.diffModeUncommitted": "Uncommitted",
    "code.pane.diffModeBranch": "Branch",
    "code.pane.switchToSplitAria": "Switch to split diff",
    "code.pane.switchToUnifiedAria": "Switch to unified diff",
    "code.pane.splitTitle": "Split view",
    "code.pane.unifiedTitle": "Unified view",
    "code.pane.markReviewedAria": "Mark as reviewed",
    "code.pane.reviewed": "Reviewed",
    "code.pane.confirmRevertFile": "Confirm revert",
    "code.pane.revertFile": "Revert file",
    "code.pane.openFile": "Open file",
    "code.pane.edit": "Edit",
    "code.pane.saving": "Saving…",
    "code.pane.save": "Save",
    "code.pane.closeAria": "Close workspace pane",
    "code.pane.binaryDiff": "Text diff preview is not supported for binary files.",
    "code.pane.emptyTurnDiff": "No text diff for this file in this turn.",
    "code.pane.emptyBranchDiff":
      "No diff against base branch (or base branch not found).",
    "code.pane.emptyUncommittedDiff":
      "No uncommitted changes for this file in the workspace.",
    "code.pane.diffTruncated":
      "Diff is too large and was truncated at the 256 KiB safety budget.",
    "code.pane.markHunkReviewedAria": "Mark hunk {index} as reviewed",
    "code.pane.hunkReviewed": "Reviewed",
    "code.pane.confirmRevertHunk": "Confirm revert",
    "code.pane.revertHunk": "Revert hunk",
    "code.pane.binaryPreview": "Text preview is not supported for binary files.",
    "code.pane.editFileAria": "Edit {path}",
    "code.pane.fileTruncated":
      "File is large; only a portion is displayed.",
    "code.pane.loadMoreLines": "Load more lines",

    // useCodeWorkspaceController
    "code.controller.removedProjectNamed":
      "Removed project \"{title}\" from Code (project and folders are kept).",
    "code.controller.removedProject":
      "Removed project from Code (project and folders are kept).",
    "code.controller.verifyCommandFailed":
      "Verification command failed (exit code {exitCode}): {command}",
    "code.controller.verifyRunError": "Failed to run verification command.",
    "code.controller.gitStatusError": "Failed to read workspace status.",
    "code.controller.loadMoreChangesError": "Failed to load more changes.",
    "code.controller.localDirUnsupported":
      "Local folder selection is not supported here. Please open in the desktop app.",
    "code.controller.addedProjectDir": "Added working folder to project.",
    "code.controller.addProjectDirError": "Failed to add project folder.",
    "code.controller.projectNameRequired": "Please enter a project name.",
    "code.controller.createdProject":
      "Created project \"{title}\" and added it to Code.",
    "code.controller.openedProjectInCode":
      "Opened project \"{title}\" in Code.",
    "code.controller.addedProjectToCode":
      "Added project \"{title}\" to Code.",
    "code.controller.promotedProject":
      "Linked folder to project \"{title}\".",
    "code.controller.createdWorktree": "Created worktree branch {branch}.",
    "code.controller.removedWorktree": "Removed worktree.",
    "code.controller.turnDiffError": "Failed to load turn file changes.",
    "code.controller.rewindLabelDual": "Memory and files rewound",
    "code.controller.rewindLabelFiles": "Workspace files rewound",
    "code.controller.undoRewindNotice":
      "Rewind undone. Workspace and chat restored to the previous state.",
    "code.controller.revertedFile":
      "Reverted uncommitted changes in {path}.",
    "code.controller.revertedHunk":
      "Reverted hunk #{index} in {path}.",

    // Terminal
    "code.terminal.readUnavailable":
      "Terminal is temporarily unreadable. Check the Runtime connection and retry.",
    "code.terminal.uncertainBlocked":
      "The previous input submission is unconfirmed. Further input is paused and will not be resent automatically.",
    "code.terminal.errorReadCatalog": "Unable to load terminal sessions.",
    "code.terminal.errorCursorStalled":
      "Terminal pagination did not advance. Please reload the list.",
    "code.terminal.errorLoadMore": "Unable to load more terminals.",
    "code.terminal.errorReadScreen": "Unable to read terminal screen.",
    "code.terminal.pendingSwitchBlocked":
      "Unconfirmed input is still pending. Please review and copy it first; switching will not resend it.",
    "code.terminal.errorSaveSelection": "Terminal selection was not saved.",
    "code.terminal.pendingNewBlocked":
      "Unconfirmed input is still pending. Please review and copy it before opening a new terminal.",
    "code.terminal.createdSelectionNotSaved":
      "Terminal created, but selection was not saved. Click to verify without creating a duplicate.",
    "code.terminal.createReceiptPending":
      "Creation receipt is not confirmed yet. Click + to check.",
    "code.terminal.createReceiptUnconfirmed":
      "Creation receipt is unconfirmed; clicking again only verifies the same request.",
    "code.terminal.appAria": "Terminal cognitive app",
    "code.terminal.tabsAria": "Terminal sessions",
    "code.terminal.fullAccessAria":
      "Full access enabled without workspace sandbox restrictions",
    "code.terminal.fullAccessTitle":
      "Full access enabled without workspace sandbox restrictions. See the session tab for details.",
    "code.terminal.olderOutput": "Earlier output",
    "code.terminal.newerOutput": "Newer output",
    "code.terminal.latestScreenAria": "Latest screen",
    "code.terminal.latestScreenTitle":
      "Return to latest screen and resume keyboard input",
    "code.terminal.copyAriaCopied": "Terminal text copied",
    "code.terminal.copyAriaFailed": "Copy failed, click to retry",
    "code.terminal.copyAriaIdle": "Copy current screen text",
    "code.terminal.newAriaOpening": "Creating terminal",
    "code.terminal.newAriaCheck": "Verify new terminal",
    "code.terminal.newAriaIdle": "New terminal",
    "code.terminal.newTitleOpening": "Creating terminal…",
    "code.terminal.newTitleCheck":
      "Verify previous creation without creating a duplicate",
    "code.terminal.refreshAria": "Refresh terminal",
    "code.terminal.refreshTitle":
      "Re-verify terminal without executing commands",
    "code.terminal.createErrorNotice":
      "{error} No Agent message was sent; verification uses the original creation ID and will not replay commands.",
    "code.terminal.disconnectedNotice":
      "Terminal live connection lost. Waiting to reconnect or click Refresh to check.",
    "code.terminal.refreshCheck": "Refresh & check",
    "code.terminal.scrollbackBanner":
      "Viewing scrollback history ({lines} lines up). Keyboard input is paused.",
    "code.terminal.jumpToBottom": "Jump to bottom",
    "code.terminal.pendingCopyFailed": "Copy failed, retry",
    "code.terminal.pendingCopyIdle": "Copy unconfirmed input",
    "code.terminal.acknowledgeReset": "Verified, clear and resume input",
    "code.terminal.readingScreen": "Reading terminal screen…",
    "code.terminal.emptySelect": "Select a terminal",
    "code.terminal.emptyOffline": "Unable to connect to terminal",
    "code.terminal.emptyUnavailable": "Terminal sessions unavailable",
    "code.terminal.emptyConnecting": "Connecting to terminal…",
    "code.terminal.emptyReading": "Loading terminal sessions…",
    "code.terminal.emptyNone": "No terminal sessions yet",
    "code.terminal.newTerminalButton": "New terminal",
    "code.terminal.loadingMore": "Loading…",
    "code.terminal.loadMoreTerminals": "Load more terminals",

    // TerminalCanvas
    "code.terminal.inputAria": "Terminal input",
    "code.terminal.screenAria": "Live terminal screen",

    // terminal-context
    "code.terminal.contextActive": "Terminal · Active session",
    "code.terminal.contextEmpty": "Terminal · No session selected",
    "code.terminal.contextBoundDesc": "Linked terminal: {id}",
    "code.terminal.contextEmptyDesc":
      "Create or select a terminal so messages link to the same session.",

    // terminal-input
    "code.terminal.inputLeft":
      "Left terminal with unconfirmed input retained. Review and copy it first; it will not continue sending in the background.",
    "code.terminal.inputInvalid":
      "Input is too long or contains invalid characters. Sending stopped without truncating.",
    "code.terminal.inputUnconfirmed":
      "Input receipt was not confirmed; further input is paused. Check the terminal—nothing will be resent automatically and pending text remains on this page.",

    // terminal-presentation
    "code.terminal.state.starting": "Connecting",
    "code.terminal.state.open": "Connected",
    "code.terminal.state.exited": "Process exited",
    "code.terminal.state.closed": "Session closed",
    "code.terminal.state.lost": "Connection lost",
    "code.terminal.state.unknown": "Connection status pending",
    "code.terminal.meta.cwd": "Initial directory: {cwd}",
    "code.terminal.meta.shell": "Shell: {shell}",
    "code.terminal.meta.target": "Execution node: {target}",
    "code.terminal.meta.sandboxEnforced": "Workspace sandbox",
    "code.terminal.meta.sandboxDisabled":
      "Full access (no workspace sandbox)",
    "code.terminal.meta.sandboxUnknown": "Sandbox status pending",
    "code.terminal.meta.networkAllowed": "allowed",
    "code.terminal.meta.networkRestricted": "restricted",
    "code.terminal.meta.accessAndNetwork": "{sandbox} · Network {network}",
    "code.terminal.meta.exitCode": "Exit code: {code}",
    "code.terminal.notice.offline":
      "App connection lost. Terminal is temporarily read-only; unconfirmed commands will not be resent.",
    "code.terminal.notice.error":
      "{error} Existing sessions will not be re-executed.",
    "code.terminal.notice.exitCode": " (exit code {code})",
    "code.terminal.notice.lastScreen": "Showing last screen; ",
    "code.terminal.notice.ended":
      "{state}{exit}. {lastScreen}Previous commands will not be resent automatically.",
    "code.terminal.notice.disconnected":
      "Terminal disconnected and read-only. Previous commands will not be resent automatically.",
    "code.terminal.notice.inputUnsupported":
      "Terminal is read-only: Runtime does not provide keyboard input support yet.",
  },
});
