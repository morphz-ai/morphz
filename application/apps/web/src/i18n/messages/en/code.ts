import type { codeZh } from "../zh/code.js";

export const codeEn: Readonly<Record<keyof typeof codeZh, string>> = {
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
  };
