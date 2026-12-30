import type { collaboratorsZh } from "../zh/collaborators.js";

export const collaboratorsEn: Readonly<Record<keyof typeof collaboratorsZh, string>> = {
    // Common actions & labels
    "collaborators.action.addPartner": "Add collaborator",
    "collaborators.action.cancel": "Cancel",
    "collaborators.action.close": "Close",
    "collaborators.action.closeDialog": "Close dialog",
    "collaborators.action.connect": "Connect",
    "collaborators.action.connecting": "Connecting…",
    "collaborators.action.copy": "Copy",
    "collaborators.action.copied": "Copied",
    "collaborators.action.done": "Done",
    "collaborators.action.refresh": "Refresh",
    "collaborators.action.retry": "Retry",
    "collaborators.action.save": "Save",
    "collaborators.action.saving": "Saving…",
    "collaborators.action.reset": "Reset",

    // Sidebar
    "collaborators.sidebar.ariaLabel": "Collaborator chats",
    "collaborators.sidebar.discoverToolOne": "Found {count} local tool",
    "collaborators.sidebar.discoverTools": "Found {count} local tools",

    // Hook errors
    "collaborators.error.loadList": "Failed to load collaborators.",
    "collaborators.error.loadFailed": "Failed to load. Please try again.",
    "collaborators.error.saveFailed": "Failed to save. Please try again.",
    "collaborators.error.nameRequired": "Please enter a name.",
    "collaborators.error.scopeRequired": "Please select at least one permission.",
    "collaborators.error.projectRequired": "Please select at least one project.",
    "collaborators.error.tokenNameRequired": "Please enter a token name.",
    "collaborators.error.tokenScopeRequired":
      "Please select at least one permission.",
    "collaborators.error.assignFailed":
      "Failed to assign task. Please try again.",
    "collaborators.error.updateStatusFailed": "Failed to update status.",
    "collaborators.error.addFailed":
      "Failed to add collaborator. Please try again.",
    "collaborators.error.createTokenFailed": "Failed to create token.",
    "collaborators.error.removeFailed":
      "Failed to remove collaborator. Please try again.",
    "collaborators.error.revokeFailed":
      "Failed to revoke token. Please try again.",
    "collaborators.error.connectToolFailed": "Failed to connect {name}.",
    "collaborators.error.bindToolFailed": "Failed to connect {name}.",
    "collaborators.error.disconnectToolFailed": "Failed to disconnect {name}.",

    // Mentions
    "collaborators.mentions.externalPartner": "External partner",
    "collaborators.mentions.morphzSubtitle":
      "Local agent · collaborates in this chat only",
    "collaborators.mentions.currentPartner": "Current collaborator",

    // Helpers: assignee & scopes & access labels
    "collaborators.assignee.revoked": "Revoked collaborator",
    "collaborators.scope.tasksRead": "View tasks",
    "collaborators.scope.tasksComment": "Comment on tasks",
    "collaborators.scope.tasksDeliver": "Deliver tasks",
    "collaborators.scope.tasksWrite": "Edit tasks",
    "collaborators.scope.docsRead": "View library",
    "collaborators.scope.docsWrite": "Edit library",
    "collaborators.scope.chatSend": "Send messages",
    "collaborators.scope.chatRead": "View chat",
    "collaborators.scope.projectsRead": "View projects",
    "collaborators.scope.tasksAdmin": "Review tasks",
    "collaborators.scope.collaboratorsAdmin": "Manage collaborators",
    "collaborators.scope.tokensAdmin": "Manage tokens",

    "collaborators.access.unfiledTask.assigned": "Assigned tasks only",
    "collaborators.access.unfiledTask.all": "All unfiled tasks",
    "collaborators.access.unfiledTask.none": "No access",
    "collaborators.access.unfiledDoc.linked": "Task-linked library only",
    "collaborators.access.unfiledDoc.read": "Read-only unfiled library",
    "collaborators.access.unfiledDoc.write": "Read & write unfiled library",
    "collaborators.access.unfiledDoc.none": "No access",
    "collaborators.access.project.none": "No access",
    "collaborators.access.project.selected": "Selected projects",
    "collaborators.access.project.all": "All projects",
    "collaborators.access.context.shared": "Shared main memory",
    "collaborators.access.context.isolated": "Isolated memory",

    "collaborators.summary.assignedTasks": "Assigned tasks",
    "collaborators.summary.allUnfiledTasks": "All unfiled tasks",
    "collaborators.summary.allProjects": "All projects",
    "collaborators.summary.selectedProjectOne": "{count} project",
    "collaborators.summary.selectedProjects": "{count} projects",
    "collaborators.summary.docsWrite": "Read & write library",
    "collaborators.summary.docsRead": "Read-only library",
    "collaborators.summary.docsLinked": "Linked library",
    "collaborators.summary.isolatedMemory": "Isolated memory",
    "collaborators.summary.chatOnly": "Chat only",

    // Helpers: presets
    "collaborators.preset.fullCollab.title": "Full collaboration",
    "collaborators.preset.fullCollab.badge": "Recommended",
    "collaborators.preset.fullCollab.description":
      "Access all projects, create and follow up on tasks and library items freely in shared context.",
    "collaborators.preset.focused.title": "Focused execution",
    "collaborators.preset.focused.description":
      "See only assigned tasks and linked library items; communicate and deliver in a dedicated chat.",
    "collaborators.preset.projectPartner.title": "Project partner",
    "collaborators.preset.projectPartner.description":
      "Read and write tasks and library items in selected projects for deep collaboration.",
    "collaborators.preset.readonlyAdvisor.title": "Read-only advisor",
    "collaborators.preset.readonlyAdvisor.description":
      "View library items and tasks and join discussions without making changes.",

    // Helpers: onboarding prompts
    "collaborators.prompt.mcpEnvRemote":
      "environment variables MORPHZ_URL=\"{remoteOrigin}\" and MORPHZ_TOKEN=\"{token}\"",
    "collaborators.prompt.mcpEnvLocal":
      "environment variable MORPHZ_TOKEN=\"{token}\"",
    "collaborators.prompt.agentOnboarding":
      "Please connect yourself to my Morphz workspace as collaborator \"{partnerName}\" to collaborate with my Morphz.\n\nChoose either option below (MCP is recommended):\n1. MCP server setup: add a morphz server in your MCP config with command morphz, args [\"mcp\"], and {mcpEnv}.\n2. CLI login: if you can run terminal commands directly, execute:\n{cliLogin}\n\nOnce connected, immediately verify connectivity with two steps:\n1. Call morphz_whoami or run morphz whoami to confirm your identity.\n2. Call morphz_tasks_list to check tasks assigned to you, and use morphz_chat_send to say hello to Morphz.",
    "collaborators.prompt.antigravityBridgeEnable":
      "Please enable the installed Morphz Bridge sidecar in Antigravity so Morphz can send collaboration messages directly into Antigravity desktop sessions:\n\n1. Check whether ~/.gemini/config/sidecars/morphz-bridge/sidecar.json exists. If not, remind me to click \"Connect\" or \"Sync config\" for Antigravity on the Morphz Collaborators page first.\n2. Retrieve the ANTIGRAVITY_PROJECT_ID for my current Antigravity project. If this session is not linked to a project, ask me which project to bind to first.\n3. Read ~/.gemini/config/config.json, keep all existing settings intact, and merge under sidecars:\n   \"morphz-bridge\": { \"enabled\": true, \"projectId\": \"<ANTIGRAVITY_PROJECT_ID>\" }\n4. After saving, tell me to restart the Antigravity app once to start Morphz Bridge. Once restarted, Morphz will show \"Desktop bridged\".",

    // Conversation view
    "collaborators.chat.permission.default": "Default permission",
    "collaborators.chat.permission.readonly": "Read-only",
    "collaborators.chat.permission.workspaceWrite": "Workspace read & write",
    "collaborators.chat.permission.fullAccess": "Full access",
    "collaborators.chat.invocationCancelledNotice": "Invocation cancelled",
    "collaborators.chat.invocationCancelFailedNotice":
      "Failed to cancel invocation",
    "collaborators.chat.loadHistoryError":
      "Failed to load conversation history. Please try again.",
    "collaborators.chat.time.justNow": "Just now",
    "collaborators.chat.time.minutesAgo": "{count}m ago",
    "collaborators.chat.time.hoursAgo": "{count}h ago",
    "collaborators.chat.session.new": "New session",
    "collaborators.chat.session.newDetail": "Start a new isolated context",
    "collaborators.chat.session.triggerLabel": "Target session · {label}",
    "collaborators.chat.session.menuLabel": "Select target session",
    "collaborators.chat.session.headLabel": "Target session",
    "collaborators.chat.session.refresh": "Refresh sessions",
    "collaborators.chat.dir.defaultLabel": "Working directory",
    "collaborators.chat.dir.triggerLabel": "Working directory · {label}",
    "collaborators.chat.dir.menuLabel": "Select working directory",
    "collaborators.chat.dir.empty": "No authorized working directories",
    "collaborators.chat.dir.emptyDetail":
      "Authorize a directory in project or collaborator settings first",
    "collaborators.chat.connection.uiBridge": "Desktop bridged",
    "collaborators.chat.connection.cliOnly": "CLI mode",
    "collaborators.chat.connection.desktopNotReady": "Desktop not ready",
    "collaborators.chat.connection.cliMissing": "CLI not detected",
    "collaborators.chat.connection.checking": "Checking connection",
    "collaborators.chat.permission.triggerLabel":
      "Permissions · {permission} · {connection}",
    "collaborators.chat.permission.menuLabel": "Permissions & connection",
    "collaborators.chat.permission.headLabel": "Execution & connection",
    "collaborators.chat.bridge.copyPrompt": "Copy Antigravity setup prompt",
    "collaborators.chat.bridge.copyPromptDetail":
      "Paste into Antigravity to enable the desktop bridge",
    "collaborators.chat.bridge.copyPromptNotice":
      "Setup prompt copied — paste it into Antigravity to finish configuration",
    "collaborators.chat.bridge.copyPromptError":
      "Copy failed — please try again in collaborator settings",
    "collaborators.chat.forwardBlock": "Input from {agentName}:\n{text}",
    "collaborators.chat.forwardNotice":
      "Added to composer — review and send when ready",
    "collaborators.chat.forwardLabel": "Forward to {name}",
    "collaborators.chat.error.noTargets":
      "Direct messaging is unavailable right now. Type @{agentName} to collaborate here, or enable outbound invocation in settings.",
    "collaborators.chat.error.runtimeOffline":
      "Local agent runtime is disconnected; unable to @Morphz right now.",
    "collaborators.chat.error.missingCwdSelf":
      "Please select a working directory in the bottom-left menu first.",
    "collaborators.chat.error.missingCwdOther":
      "Please configure a working directory for {name} in the menu or collaborator settings first.",
    "collaborators.chat.error.defaultTarget": "Target",
    "collaborators.chat.error.sendFailed": "Send failed",
    "collaborators.chat.error.failureItem": "{name}: {reason}",
    "collaborators.chat.error.failureJoin": "; ",
    "collaborators.chat.route.meTo": "Me → {name}",
    "collaborators.chat.route.multi": "Sending to {names}",
    "collaborators.chat.route.single": "Send to {name}",
    "collaborators.chat.badge.resumed": "Resumed",
    "collaborators.chat.badge.sending": "Sending",
    "collaborators.chat.badge.dispatched": "Delivered · Running",
    "collaborators.chat.badge.running": "Running",
    "collaborators.chat.badge.failed": "Failed",
    "collaborators.chat.badge.cancelled": "Cancelled",
    "collaborators.chat.invocation.runningText": "Running…",
    "collaborators.chat.invocation.cancelling": "Cancelling…",
    "collaborators.chat.invocation.cancel": "Cancel",
    "collaborators.chat.invocation.completedEmpty":
      "Completed with no text output.",
    "collaborators.chat.invocation.cancelledFallback": "Invocation cancelled.",
    "collaborators.chat.invocation.failedFallback":
      "Execution did not complete.",
    "collaborators.chat.placeholder.direct":
      "Message {name}, or type @ to mention {agentName} or other collaborators…",
    "collaborators.chat.placeholder.passive":
      "Type @{agentName} or another collaborator to collaborate…",
    "collaborators.chat.loading": "Loading conversation history…",
    "collaborators.chat.empty.title": "No messages yet",
    "collaborators.chat.empty.directDesc":
      "Message {name} below, or type @ to bring in {agentName} and other collaborators.",
    "collaborators.chat.empty.passiveComposerDesc":
      "Type @{agentName} to collaborate with the local agent here, or enable outbound invocation in settings to message {name} directly.",
    "collaborators.chat.empty.passiveDesc":
      "Messages from {name} and replies from {agentName} will appear here in real time once connected.",
    "collaborators.chat.mention.listboxAria": "Select recipient",
    "collaborators.chat.composer.formAria": "Message {name}",
    "collaborators.chat.composer.textareaAria": "Type a message to {name}",
    "collaborators.chat.composer.passiveOutboundDisabled":
      "Outbound disabled · type @{agentName} to collaborate",
    "collaborators.chat.composer.passiveInboundOnly":
      "Inbound only · type @{agentName} to collaborate",
    "collaborators.chat.composer.openSettings": "Open settings",
    "collaborators.chat.composer.sending": "Sending",
    "collaborators.chat.composer.sendAria": "Send message",
    "collaborators.chat.composer.sendTitle": "Send",
    "collaborators.chat.hint.outboundDisabled":
      "Outbound invocation is disabled; you cannot message directly from this chat.",
    "collaborators.chat.hint.noDriver":
      "No outbound driver configured; only inbound connections to Morphz are supported.",
    "collaborators.chat.hint.enableInSettings": "Enable in settings",

    // Workspace: execution & outbound options
    "collaborators.taskStatus.planned": "Planned",
    "collaborators.taskStatus.active": "Active",
    "collaborators.taskStatus.waiting": "Waiting",
    "collaborators.taskStatus.completed": "Completed",
    "collaborators.taskStatus.cancelled": "Cancelled",
    "collaborators.taskStatus.awaitingReview": "Awaiting review",

    "collaborators.outbound.driver.none": "Disabled (inbound only)",
    "collaborators.outbound.driver.custom": "External adapter (custom)",
    "collaborators.outbound.policy.inherit":
      "Inherit current Morphz session permissions",
    "collaborators.outbound.policy.readonly": "Read-only analysis only",
    "collaborators.outbound.policy.workspaceWrite": "Allow workspace edits",

    // Workspace: date / relative time
    "collaborators.token.neverExpires": "Never expires",
    "collaborators.token.expiresAt": "Expires {date}",
    "collaborators.token.defaultPersonalName": "Personal token",
    "collaborators.status.notConnectedYet": "Not connected yet",
    "collaborators.status.activeJustNow": "Active just now",
    "collaborators.status.paused": "Paused",
    "collaborators.status.connected": "Connected",

    // Workspace: notices
    "collaborators.notice.presetSwitched": "Switched to {title}",
    "collaborators.notice.connectedTool":
      "Connected {name}. Config written to {path}",
    "collaborators.notice.resyncedTool":
      "Resynced {name} using existing token. Config written to {path}",
    "collaborators.notice.boundTool":
      "Connected {name}. Config written to {path}",
    "collaborators.notice.disconnectedTool": "Disconnected {name}",
    "collaborators.notice.assigned": "Assigned to {name}",
    "collaborators.notice.permissionsSaved": "Permissions saved",
    "collaborators.notice.resumed": "Resumed {name}",
    "collaborators.notice.paused": "Paused {name}",
    "collaborators.notice.removed": "Removed {name}",
    "collaborators.notice.revoked": "Revoked {name}",
    "collaborators.notice.copiedBridgePrompt":
      "Copied Antigravity setup prompt",
    "collaborators.notice.copiedToken": "Token copied",
    "collaborators.notice.copiedPrompt": "Prompt copied",

    // Workspace: toolbar & shell
    "collaborators.workspace.ariaLabel": "Collaborators",
    "collaborators.workspace.loading": "Loading…",
    "collaborators.toolbar.tabsAria": "Collaborator view",
    "collaborators.toolbar.tabChat": "Chat",
    "collaborators.toolbar.tabTasks": "Tasks",
    "collaborators.toolbar.tabSettings": "Settings",
    "collaborators.toolbar.partnerCountOne": "{count} collaborator",
    "collaborators.toolbar.partnerCount": "{count} collaborators",
    "collaborators.toolbar.discoverHintOne": "· {count} tool ready to connect",
    "collaborators.toolbar.discoverHint": "· {count} tools ready to connect",
    "collaborators.toolbar.personalTokens": "Personal tokens",

    // Workspace: welcome & overview
    "collaborators.welcome.title": "Connect agents & collaborators",
    "collaborators.welcome.description":
      "Each connected agent gets its own identity and dedicated chat, collaborating strictly within the boundaries you allow.",
    "collaborators.welcome.toolsAria": "Tools found on this device",
    "collaborators.welcome.connecting": "Connecting…",
    "collaborators.welcome.connect": "Connect",
    "collaborators.welcome.addManually": "Add agent manually",
    "collaborators.empty.title": "Add your first collaborator",
    "collaborators.empty.description":
      "Give an agent collaborator its own identity, assign tasks, and watch it collaborate with Morphz in real time.",

    "collaborators.banner.connectedTitle": "Connected {name}",
    "collaborators.banner.configWrittenPrefix": "Config written to ",
    "collaborators.banner.configWrittenSuffix":
      ". Start a new session in {name} to begin collaborating.",
    "collaborators.banner.antigravitySidecarNote":
      " Morphz Bridge sidecar files were also written — enable Sidecars in Antigravity settings to connect directly to desktop sessions.",
    "collaborators.banner.copiedBridgePrompt": "Setup prompt copied",
    "collaborators.banner.copyBridgePrompt": "Copy bridge setup prompt",
    "collaborators.banner.copyToken": "Copy token",
    "collaborators.banner.dismiss": "Got it",

    "collaborators.overview.partners": "Collaborators",
    "collaborators.overview.openChat": "Open chat →",
    "collaborators.overview.discovery": "Found on this device",
    "collaborators.overview.syncing": "Syncing…",
    "collaborators.overview.syncConfig": "Sync config",

    // Workspace: tasks tab
    "collaborators.tasks.heading": "Assigned tasks",
    "collaborators.tasks.newAssign": "Assign task",
    "collaborators.tasks.viewAll": "View all",
    "collaborators.tasks.assignPlaceholder": "Assign a task to {name}…",
    "collaborators.tasks.projectAria": "Project",
    "collaborators.tasks.unfiled": "Unfiled",
    "collaborators.tasks.projectFallback": "Project",
    "collaborators.tasks.assigning": "Assigning…",
    "collaborators.tasks.assign": "Assign",
    "collaborators.tasks.loading": "Loading tasks…",
    "collaborators.tasks.empty": "No tasks assigned to {name} yet.",
    "collaborators.tasks.assignAction": "Assign task",

    // Workspace: settings tab
    "collaborators.settings.presets": "Permission presets",
    "collaborators.settings.allowedProjects": "Allowed projects",
    "collaborators.settings.noProjectsForEdit":
      "No projects available yet. Create a project to select it here.",
    "collaborators.settings.noProjects": "No projects available yet.",
    "collaborators.settings.advanced": "Advanced settings",
    "collaborators.settings.customBadge": "Custom",
    "collaborators.settings.field.name": "Name",
    "collaborators.settings.field.role": "Role",
    "collaborators.settings.field.rolePlaceholder": "e.g. Dev, Review, Design",
    "collaborators.settings.field.namePlaceholder":
      "e.g. Codex, Claude Code",
    "collaborators.settings.field.unfiledTask": "Unfiled tasks",
    "collaborators.settings.field.unfiledDoc": "Unfiled library",
    "collaborators.settings.field.projectAccess": "Project access",
    "collaborators.settings.field.contextSharing": "Memory sharing",
    "collaborators.settings.field.scopes": "Permissions",

    "collaborators.settings.outbound": "Outbound invocation",
    "collaborators.settings.outbound.driver": "Driver",
    "collaborators.settings.outbound.permissionPolicy":
      "Max invocation permission",
    "collaborators.settings.outbound.defaultCwd": "Default working directory",
    "collaborators.settings.outbound.defaultCwdPlaceholder":
      "Leave blank to use the authorized directory of the current Morphz session",
    "collaborators.settings.outbound.enable": "Allow Morphz to invoke proactively",
    "collaborators.settings.outbound.allowBackground":
      "Allow automatic invocation in background tasks",
    "collaborators.settings.outbound.wakeupOnComplete":
      "Auto-wake agent on async completion",

    "collaborators.settings.localTools": "Local tools",
    "collaborators.settings.localToolsHint":
      "Writes config automatically without affecting existing settings",
    "collaborators.settings.toolBoundOther": "Connected to another collaborator",
    "collaborators.settings.toolDisconnected": "Not connected",
    "collaborators.settings.toolResync": "Resync",
    "collaborators.settings.toolDisconnecting": "Disconnecting…",
    "collaborators.settings.toolDisconnect": "Disconnect",

    "collaborators.settings.tokens": "Access tokens",
    "collaborators.settings.newToken": "New token",
    "collaborators.settings.noTokens": "No access tokens yet.",
    "collaborators.token.status.active": "Active",
    "collaborators.token.status.expired": "Expired",
    "collaborators.token.status.revoked": "Revoked",
    "collaborators.token.confirmRevoke": "Confirm revoke",
    "collaborators.token.revoke": "Revoke",

    "collaborators.settings.manualSetup": "Manual setup",
    "collaborators.snippet.cliLogin": "CLI login",
    "collaborators.snippet.mcpConfig": "MCP config",

    "collaborators.settings.lifecycle": "Collaborator status",
    "collaborators.settings.lifecycleHint":
      "When paused, the collaborator cannot connect. Removing revokes all associated tokens immediately.",
    "collaborators.settings.pause": "Pause",
    "collaborators.settings.resume": "Resume",
    "collaborators.settings.confirmRemove": "Confirm remove",
    "collaborators.settings.removePartner": "Remove collaborator",

    // Dialogs
    "collaborators.dialog.create.expiryLabel": "Token expiration",
    "collaborators.dialog.create.submitting": "Adding…",
    "collaborators.dialog.create.submit": "Add",
    "collaborators.dialog.expiry.days": "{count} days",

    "collaborators.pat.title": "Personal tokens",
    "collaborators.pat.description":
      "Access Morphz as yourself from the CLI or external tools with full permissions. To connect another agent, add it as a separate collaborator instead.",
    "collaborators.pat.listHeading": "Tokens",
    "collaborators.pat.empty": "No personal tokens yet.",

    "collaborators.dialog.token.titleForPartner": "New token for {name}",
    "collaborators.dialog.token.titlePersonal": "New personal token",
    "collaborators.dialog.token.expiryLabel": "Expiration",
    "collaborators.dialog.token.scopesLabel": "Permissions",
    "collaborators.dialog.token.submitting": "Creating…",
    "collaborators.dialog.token.submit": "Create",

    "collaborators.secret.titleAdded": "Added {name}",
    "collaborators.secret.subtitleWriteFailed":
      "Could not automatically write config for {name}. Copy the prompt below or expand Advanced options to finish setup.",
    "collaborators.secret.titleManualBind":
      "Token created — connect {name} manually",
    "collaborators.secret.titleMintedForPartner": "New token created for {name}",
    "collaborators.secret.titleMintedPersonal": "Personal token created",
    "collaborators.secret.warning":
      "This token is shown only once. Store it safely before closing this dialog.",
    "collaborators.secret.promptHeading": "Prompt for agent",
    "collaborators.secret.copyPrompt": "Copy prompt",
    "collaborators.secret.advancedOptions": "Advanced options",
  };
