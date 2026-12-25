import type { applicationsZh } from "../zh/applications.js";

export const applicationsEn: Readonly<Record<keyof typeof applicationsZh, string>> = {
    // Common / shared across applications domain
    "applications.common.experimentalBadge": "Experimental",
    "applications.common.builtinBadge": "Built-in",
    "applications.common.cancel": "Cancel",
    "applications.common.save": "Save",
    "applications.common.saving": "Saving…",
    "applications.common.saved": "Saved",
    "applications.common.loading": "Loading…",
    "applications.common.retry": "Retry",
    "applications.common.back": "Back",
    "applications.common.install": "Install",
    "applications.common.uninstallApp": "Uninstall app",
    "applications.common.confirmUninstall": "Uninstall",
    "applications.common.uninstalling": "Uninstalling…",
    "applications.common.openInterface": "Open view",
    "applications.common.openStandaloneInterface": "Open app view",
    "applications.common.useForThisInput": "Use for this input",
    "applications.common.removeFromSidebar": "Remove from sidebar",
    "applications.common.pinToSidebar": "Pin to sidebar",
    "applications.common.removeFromDock": "Remove from Dock",
    "applications.common.pinToDock": "Pin to Dock",
    "applications.common.shortcutActionsAria": "{title} quick actions",
    "applications.common.countApps": "{count} apps",
    "applications.common.packageFileLabel": "App package file",
    "applications.common.uninstallDataImpact":
      "Uninstalling disables data access and removes this app from the installed list. Existing history will be preserved.",

    // Experimental apps
    "applications.experimental.reader.title": "Reader",
    "applications.experimental.reader.summary":
      "Deep reading, annotations, and highlighting are still being refined",
    "applications.experimental.writing.title": "Writer",
    "applications.experimental.writing.summary":
      "Document studio, typography, and collaboration workflows are still being polished",
    "applications.experimental.scriptStudio.title": "Script Studio",
    "applications.experimental.scriptStudio.summary":
      "Episode breakdown and multi-stage generation workflows are still being refined",
    "applications.experimental.terminal.title": "Terminal",
    "applications.experimental.terminal.summary":
      "Interactive terminal UI and layout experience are still being refined",
    "applications.experimental.code.title": "Code",
    "applications.experimental.code.summary":
      "Code workspace, multi-project flows, and diff review are still being refined",

    // Trust tier & privacy
    "applications.trust.conversation.none": "No access",
    "applications.trust.conversation.appScoped": "App chats only",
    "applications.trust.conversation.project": "Current project chats",
    "applications.trust.conversation.all": "All chats",
    "applications.trust.tier.airGapped.label": "Offline",
    "applications.trust.tier.airGapped.summary":
      "No network access. Data stays on this device.",
    "applications.trust.tier.connected.label": "Connected",
    "applications.trust.tier.connected.summary":
      "Can access external services. Cannot read all chats or memory.",
    "applications.trust.loadError": "Failed to load settings. Please retry.",
    "applications.trust.saveError": "Failed to save settings. Please retry.",
    "applications.trust.sectionTitle": "Runtime & privacy",
    "applications.trust.conversationScopeLabel": "Chat read scope",
    "applications.trust.allowMemoryRead": "Allow memory access",

    // OAuth connection section
    "applications.oauth.startError":
      "Failed to start authorization. Check the URLs and retry.",
    "applications.oauth.connectedNotice": "Account connected",
    "applications.oauth.completeError":
      "Failed to complete authorization. Please retry.",
    "applications.oauth.sectionTitle": "Account authorization",
    "applications.oauth.status.connected": "Connected",
    "applications.oauth.status.disconnected": "Not connected",
    "applications.oauth.currentClientId": "Current client ID: {clientId}",
    "applications.oauth.reauthorize": "Reauthorize",
    "applications.oauth.connectAccount": "Connect account",
    "applications.oauth.authorizeEndpoint": "Authorization URL",
    "applications.oauth.tokenEndpoint": "Token URL",
    "applications.oauth.clientId": "Client ID",
    "applications.oauth.clientIdPlaceholder": "Enter client ID",
    "applications.oauth.scope": "Scopes",
    "applications.oauth.scopePlaceholder":
      "Optional, separate multiple scopes with spaces",
    "applications.oauth.opening": "Opening…",
    "applications.oauth.goAuthorize": "Continue to authorize",
    "applications.oauth.pendingHint":
      "The authorization page opened in your browser. Confirm there, then click below to finish connecting.",
    "applications.oauth.callbackLabel": "Callback URL or authorization code",
    "applications.oauth.callbackPlaceholder":
      "Leave blank if received automatically",
    "applications.oauth.connecting": "Connecting…",
    "applications.oauth.completeConnection": "Complete connection",

    // Cognitive document view
    "applications.document.unavailable":
      "This app view is unavailable or failed to load. Saved state and drafts are preserved.",
    "applications.document.loading": "Loading app view…",
    "applications.document.refresh": "Refresh view",
    "applications.document.close": "Close view",
    "applications.document.moreActions": "More view actions",

    // Cognitive application choices & picker
    "applications.choices.helpView":
      "Explicitly choose a data connection for this view. This does not grant new access, start tasks, or send input.",
    "applications.choices.helpInput":
      "Choose an app and data connection for this input only. This does not open a view or start work.",
    "applications.choices.empty":
      "No apps are available to choose. Your draft and target remain preserved.",
    "applications.choices.guiAbsent": "This app has no standalone view.",
    "applications.choices.guiAvailable":
      "Supports opening a standalone view or using for this input.",
    "applications.choices.guiUnavailable":
      "The app view is not available yet, but it can still be used for this input.",
    "applications.choices.actionOpen": "Open",
    "applications.choices.actionUse": "Use",
    "applications.choices.connectionAria":
      "{action} {title} {version}, data connection {connectionId}",
    "applications.choices.titleViewActive":
      "Open the authorized app view without sending or starting execution",
    "applications.choices.titleInputActive":
      "Target only the next input without sending or starting execution",
    "applications.choices.titleConnectionUnavailable":
      "This data connection is disabled or unavailable",
    "applications.choices.connectionLabel": "Data connection {connectionId}",
    "applications.choices.stateActiveSuffix": " · Active",
    "applications.choices.stateDisabledSuffix": " · Disabled",
    "applications.choices.stateUnavailableSuffix": " · Unavailable",
    "applications.choices.pickerTitleView": "Open app view",
    "applications.choices.pickerTitleInput": "App for this input",
    "applications.choices.pickerCloseAria": "Close app picker",
    "applications.choices.clearSelection": "Do not use an app",

    // Application dock
    "applications.dock.ariaLabel": "App Dock",
    "applications.dock.expand": "Expand App Dock",
    "applications.dock.collapse": "Collapse App Dock",
    "applications.dock.closeApp": "Close app",
    "applications.dock.closeAppNamed": "Close app {title}",
    "applications.dock.closeNamed": "Close {title}",
    "applications.dock.dragRemoveHint": "Remove shortcut (keeps app)",
    "applications.dock.launchError": "Unable to open this app right now.",
    "applications.dock.openNamed": "Open {title}",
    "applications.dock.cognitiveAria": "{action}: {title} {version}",
    "applications.dock.cognitiveTitle": "{title} {version} · {action}",
    "applications.dock.shortcutDragDescription":
      "Drag to reorder or drag out to remove shortcut. You can also press Alt with Left/Right arrows to reorder, or Delete to unpin.",
    "applications.dock.runningAppsAria": "Running apps",
    "applications.dock.switchToRunningAria": "Switch to running {title}",
    "applications.dock.runningTitle": "{title} · Running",
    "applications.dock.allApps": "All apps",
    "applications.dock.chooseApp": "Choose app",
    "applications.dock.authorizedAppsAria": "Authorized apps",
    "applications.dock.launcherDragDescription":
      "Drag to the Dock or sidebar to pin. Right-click or long-press for quick actions.",
    "applications.dock.manageApps": "Manage apps",

    // Builtin application titles
    "applications.builtin.objects.title": "Content",
    "applications.builtin.browser.title": "Browser",
    "applications.builtin.writing.title": "Writing",
    "applications.builtin.monitor.title": "Activity Monitor",
    "applications.builtin.routines.title": "Routines",
    "applications.builtin.cognition.title": "Cognition",
    "applications.builtin.collaborators.title": "Collaborators",
    "applications.builtin.keychain.title": "Keychain",
    "applications.builtin.reader.title": "Reader",
    "applications.builtin.scriptStudio.title": "Script Studio",

    // Application host
    "applications.host.stripAria": "{title} apps",
    "applications.host.backToSpaceOverview": "Back to {title} overview",
    "applications.host.backToAppOverview": "Back to {title} overview",
    "applications.host.manageTitle": "Apps",
    "applications.host.viewProjectContentAria": "View project content",
    "applications.host.viewSpaceContentTitle": "View content list for {title}",
    "applications.host.projectContent": "Project content",
    "applications.host.installApp": "Install app",
    "applications.host.workspaceAria": "Cognitive app workspace",
    "applications.host.sectionAria": "Apps",
    "applications.host.installedHeading": "Installed",
    "applications.host.searchLabel": "Find apps",
    "applications.host.searchClearLabel": "Clear app search",
    "applications.host.connectApp": "Add app",
    "applications.host.listAria": "App list",
    "applications.host.pinnedToSidebar": "Pinned to sidebar",
    "applications.host.pinnedToDock": "Pinned to Dock",
    "applications.host.tileDragDescription":
      "Drag to the sidebar to pin, or use the top-right menu to manage shortcuts",
    "applications.host.cognitiveTileAria": "{action}: {title} {version}",
    "applications.host.cognitiveTitleView":
      "Choose a data connection to open the view without starting work",
    "applications.host.cognitiveTitleInput":
      "Use for this input without opening a view or starting work",
    "applications.host.tilePinnedAnnouncement": "Pinned to sidebar",
    "applications.host.manageShortcutAria": "Manage {title} shortcuts",
    "applications.host.noMatches": "No matching apps found",
    "applications.host.clearSearch": "Clear search",
    "applications.host.reinstallHeading": "Available to reinstall",
    "applications.host.reinstallListAria": "Apps available to reinstall",
    "applications.host.installNamedAria": "Install {title}",
    "applications.host.dragDropToPin": "Release to pin to sidebar",
    "applications.host.dragToPin": "Drag to sidebar to pin",
    "applications.host.cognitiveUiAbsent":
      "This app has no standalone view. Its saved state and drafts are preserved.",
    "applications.host.cognitiveUiUnavailable":
      "This app view is not available yet. Its saved state and drafts are preserved.",
    "applications.host.backToAppManager": "Back to Apps",
    "applications.host.backToProject": "Back to project",
    "applications.host.returnLabelProject": "Projects",
    "applications.host.returnToWorkspace": "Back to workspace",
    "applications.host.packageTooLarge":
      "App package exceeds 1.5 MB. Save large files as workspace items.",
    "applications.host.cannotImportBuiltin": "Built-in apps cannot be imported.",
    "applications.host.invalidPackage": "Invalid app package.",
    "applications.host.uninstallDialogAria": "Confirm uninstall app",
    "applications.host.uninstallDialogTitle": "Uninstall {title}",
    "applications.host.cancelUninstallAria": "Cancel uninstall",
    "applications.host.uninstallBuiltinImpact":
      "Uninstalling closes open windows and removes it from the sidebar and Dock. You can restore it anytime under \"Available to reinstall\" below.",
    "applications.host.uninstallUiOnlyImpact":
      "Uninstalling closes related windows and deletes this app package.",
    "applications.host.uninstallFailed": "Failed to uninstall app.",
    "applications.host.installDialogAria": "Confirm install app",
    "applications.host.installDialogTitle": "Install {title}",
    "applications.host.cancelInstallAria": "Cancel install",
    "applications.host.containsExecutableUi": "Contains executable UI code",
    "applications.host.perm.artifactsRead": "Read objects in this workspace",
    "applications.host.perm.artifactsWrite":
      "Create, revise, and link objects in this workspace",
    "applications.host.perm.inputCompose": "Insert content into the input draft",
    "applications.host.sandboxRestrictions":
      "Cannot directly access your file system, accounts, network, camera, or microphone.",
    "applications.host.installing": "Installing…",
    "applications.host.allowAndInstall": "Allow & install",
    "applications.host.sandbox.notActive": "App is not currently active.",
    "applications.host.sandbox.noReadPermission":
      "App does not have read permission.",
    "applications.host.sandbox.objectNotInWorkspace":
      "Object is not in this workspace.",
    "applications.host.sandbox.noInputPermission":
      "App does not have input permission.",
    "applications.host.sandbox.referencedVersionMissing":
      "Referenced version does not exist.",
    "applications.host.sandbox.commentUnavailable":
      "Unable to add a comment right now. Please try again later.",
    "applications.host.sandbox.objectVersionMissing":
      "Object version does not exist.",
    "applications.host.sandbox.scopeChanged":
      "The app or input scope changed. Prepare the input again; your draft is preserved.",
    "applications.host.sandbox.noPrepareInputPermission":
      "App does not currently have permission to prepare this input.",
    "applications.host.sandbox.noWritePermission":
      "App does not have write permission.",
    "applications.host.sandbox.noOperationPermission":
      "App does not have permission to perform this action.",
    "applications.host.sandbox.crossWorkspaceForbidden":
      "App cannot operate on another workspace.",
    "applications.host.sandbox.cannotStartTaskExecution":
      "App cannot directly start task execution.",
    "applications.host.sandbox.cannotChangeTaskExecution":
      "App cannot directly modify task execution.",
    "applications.host.sandbox.requestFailed": "Request failed.",
    "applications.host.sandbox.iframeTitle": "{title} app view",
    "applications.host.sandbox.loadError":
      "Failed to load app view. Saved content is preserved.",

    // Cognitive app manager
    "applications.manager.installation.active": "Installed",
    "applications.manager.installation.disabled": "Disabled",
    "applications.manager.installation.unavailable": "Unavailable",
    "applications.manager.connection.active": "Active",
    "applications.manager.connection.disabled": "Disabled",
    "applications.manager.connection.unavailable": "Unavailable",
    "applications.manager.effect.read": "Read",
    "applications.manager.effect.write": "Write",
    "applications.manager.effect.execute": "Execute",
    "applications.manager.scope.project": "Current project",
    "applications.manager.scope.objects": "Specified items",
    "applications.manager.access.none": "Data access not allowed yet",
    "applications.manager.access.active": "Data access allowed",
    "applications.manager.access.disabled": "Data access disabled",
    "applications.manager.error.cancelled": "Operation cancelled.",
    "applications.manager.error.timeoutOrCancelled":
      "Request was cancelled or timed out. Submitted actions will not roll back; verify the original operation.",
    "applications.manager.error.generic":
      "Operation did not complete. Check the files, identifiers, and permissions and try again.",
    "applications.manager.error.invalidDefinitionRequest":
      "Invalid definition request.",
    "applications.manager.error.definitionChanged": "Definition has changed.",
    "applications.manager.notice.savedRefreshFailed":
      "Saved, but failed to refresh the catalog.",
    "applications.manager.notice.uninstalled": "App uninstalled",
    "applications.manager.notice.uninstalledRefreshFailed":
      "App uninstalled, but failed to refresh the catalog.",
    "applications.manager.notice.noLocalRetryRecord":
      "No retry record for this target in this window. This does not prove the original request was not submitted.",
    "applications.manager.notice.foundOriginalConnection":
      "Found the original connection request. Review its parameters before retrying.",
    "applications.manager.notice.originalRequestChangedLocal":
      "The local original request changed. Review it again; no connection request was sent.",
    "applications.manager.notice.connectedCleanupFailed":
      "Connection confirmed, but failed to clear the local retry record. Do not create the connection again.",
    "applications.manager.notice.connected": "Connection confirmed",
    "applications.manager.notice.connectedRefreshFailed":
      "Connection confirmed, but failed to refresh the catalog.",
    "applications.manager.error.fileTooLarge": "File exceeds size limit.",
    "applications.manager.error.notStandaloneUi":
      "Not a standalone UI manifest package.",
    "applications.manager.error.packageTooLarge":
      "App package exceeds size limit.",
    "applications.manager.error.invalidPackageFile":
      "Not a valid Morphz app package file.",
    "applications.manager.error.packageIdMismatch":
      "Package manifest does not match declared ID or version.",
    "applications.manager.error.incompleteAsset":
      "Incomplete package asset metadata.",
    "applications.manager.error.assetVerifyFailed":
      "Asset verification failed: {path}",
    "applications.manager.notice.packageImported": "App package imported.",
    "applications.manager.notice.installedCleanupFailed":
      "App installed, but failed to clear the local operation ID. Do not install it again.",
    "applications.manager.notice.addedNoAccess":
      "App added. No new data access has been granted yet.",
    "applications.manager.notice.addedRefreshFailed":
      "App added, but failed to refresh the catalog. No new data access has been granted yet.",
    "applications.manager.error.originalRequestChanged":
      "Original request has changed.",
    "applications.manager.notice.forgotRetryRecord":
      "Discarded the local retry record. No connections were revoked.",
    "applications.manager.notice.forgetRetryFailed":
      "Failed to clear the local record. No connection was revoked or created.",
    "applications.manager.title": "Manage apps",
    "applications.manager.closeAria": "Close app manager",
    "applications.manager.modesAria": "App management sections",
    "applications.manager.modeRegistered": "Connected apps",
    "applications.manager.modeAdd": "Add app",
    "applications.manager.uncertainAria": "Original connection request",
    "applications.manager.uncertainTitle": "Connection outcome needs verification",
    "applications.manager.field.app": "App",
    "applications.manager.field.version": "Version",
    "applications.manager.field.definitionHash": "Definition hash",
    "applications.manager.field.serviceId": "Service ID",
    "applications.manager.field.dataAuthority": "Data authority",
    "applications.manager.field.connectionId": "Connection ID",
    "applications.manager.field.originalGrantRevision":
      "Original grant revision",
    "applications.manager.field.unspecified": "Unspecified",
    "applications.manager.field.originalConnectionRevision":
      "Original connection revision",
    "applications.manager.uncertainHint":
      "Retrying submits the full original request. If it was never submitted, a connection may still be created.",
    "applications.manager.retryOriginal": "Retry original request",
    "applications.manager.stopRetrying": "Stop retrying",
    "applications.manager.forgetGroupAria": "Confirm discarding local retry",
    "applications.manager.forgetWarning":
      "The original request may have already been submitted. Discarding the local retry record will not revoke an existing connection, and creating another may result in a duplicate.",
    "applications.manager.keepOriginalRecord": "Keep original record",
    "applications.manager.confirmForgetRetry": "Discard local retry",
    "applications.manager.registeredAria": "Connected apps",
    "applications.manager.emptyTitle": "No apps connected yet",
    "applications.manager.emptyDescription":
      "Install from a file or register an existing app to manage data access permissions here.",
    "applications.manager.chooseAddMethod": "Choose how to add",
    "applications.manager.searchLabel": "Find connected apps",
    "applications.manager.searchPlaceholder": "Name, ID, or version",
    "applications.manager.noMatches": "No matching apps",
    "applications.manager.detailAria": "App details",
    "applications.manager.dataAccessTitle": "Data access",
    "applications.manager.disableDataAccess": "Disable data access",
    "applications.manager.enableDataAccess": "Allow data access",
    "applications.manager.dataAccessHint":
      "Only permits these capabilities within your authorized scope; does not change how tasks are approved.",
    "applications.manager.connectionsTitle": "Data connections",
    "applications.manager.connectionLabel": "Connection",
    "applications.manager.disableConnection": "Disable connection",
    "applications.manager.enableConnection": "Enable connection",
    "applications.manager.noConnections": "No connections yet",
    "applications.manager.createConnection": "Create connection",
    "applications.manager.error.invalidConnectionId":
      "Invalid connection ID. No connection request was sent.",
    "applications.manager.dataAuthorityIdLabel": "Data authority ID",
    "applications.manager.createConnectionNeedAccess":
      "Enable \"Allow data access\" above before creating a connection.",
    "applications.manager.createConnectionHint":
      "Use the public identifiers provided by the service. Endpoints and credentials must be preconfigured by the host.",
    "applications.manager.viewRetryRecord": "View retry record",
    "applications.manager.confirmUninstallAria": "Confirm uninstall cognitive app",
    "applications.manager.uninstallHint":
      "Remove this app version from this workspace.",
    "applications.manager.readingDefinition": "Reading definition…",
    "applications.manager.readDefinitionFailed":
      "Failed to read this app's definition.",
    "applications.manager.selectToReadDefinition":
      "Select this app to load its definition",
    "applications.manager.retryRead": "Retry reading",
    "applications.manager.selectAppPlaceholder":
      "Select an app to view its capabilities and data access",
    "applications.manager.addFromFiles": "Install from files",
    "applications.manager.addFromPackage": "Import app package",
    "applications.manager.addByRegister": "Register installed app",
    "applications.manager.reselectPackage": "Choose another package…",
    "applications.manager.selectPackage": "Choose app package…",
    "applications.manager.noFileSelected": "No file selected",
    "applications.manager.packageSummary": "{count} assets · ~{sizeKb} KB",
    "applications.manager.sensitiveCapConfirm":
      "This app can manage shared members or channel bindings. Once granted, only your foreground actions are permitted—background tasks and agents are not automatically authorized.",
    "applications.manager.definitionJsonLabel": "App definition JSON",
    "applications.manager.reselectFile": "Choose another file…",
    "applications.manager.selectJsonFile": "Choose JSON file…",
    "applications.manager.uiManifestJsonLabel": "UI manifest JSON",
    "applications.manager.filesExecutableHint":
      "This app contains executable UI code. Installation saves only the exact version you select.",
    "applications.manager.appIdLabel": "App ID",
    "applications.manager.definitionSha256Label": "Definition SHA-256",
    "applications.manager.registerHint":
      "Use the explicitly delivered app ID, version, and full definition hash without reading external UI bytes.",
    "applications.manager.configurePermissions":
      "Configure permissions & connections",
    "applications.manager.addAnotherApp": "Add another app",
    "applications.manager.adding": "Adding…",
    "applications.manager.registerApp": "Register app",
    "applications.manager.installApp": "Install app",
    "applications.manager.capabilitiesAria": "App capabilities",
    "applications.manager.hasStandaloneUi": "Includes standalone view",
    "applications.manager.noStandaloneUi": "No standalone view",
    "applications.manager.harnessInfo": " · Harness {id} {version}",
    "applications.manager.harnessDefault": " · Uses default harness",
  };
