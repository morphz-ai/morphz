import type { shellZh } from "../zh/shell.js";

export const shellEn: Readonly<Record<keyof typeof shellZh, string>> = {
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
    "shell.auth.pairingRequiredTitle": "QR code pairing required",
    "shell.auth.pairingRequiredBody":
      "Open Settings → Devices → Connect mobile on desktop Morphz to generate a browser QR code and scan to sign in.",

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
  };
