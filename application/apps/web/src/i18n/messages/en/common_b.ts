import type { common_bZh } from "../zh/common_b.js";

export const common_bEn: Readonly<Record<keyof typeof common_bZh, string>> = {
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
  };
