import type { common_aZh } from "../zh/common_a.js";

export const common_aEn: Readonly<Record<keyof typeof common_aZh, string>> = {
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
  };
