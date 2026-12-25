import type { keychainZh } from "../zh/keychain.js";

export const keychainEn: Readonly<Record<keyof typeof keychainZh, string>> = {
  // ApprovalCard.tsx (request_secret)
  "common.approval.tool.requestSecret": "Secure secret input",
  "common.approval.requestSecretLabel": "Secret request",
  "common.approval.requestSecretTarget": "Secure secret input · {target}",

  // keychain-helpers.ts
  "keychain.scope.runtime": "Global runtime",
  "keychain.scope.context": "Current project",
  "keychain.scope.session": "Current session",
  "keychain.scope.objective": "Specific objective",
  "keychain.scope.execution_target": "Execution node",

  "keychain.scopeShort.all": "All",
  "keychain.scopeShort.runtime": "Global",
  "keychain.scopeShort.context": "Project",
  "keychain.scopeShort.session": "Session",
  "keychain.scopeShort.objective": "Objective",
  "keychain.scopeShort.execution_target": "Node",

  "keychain.scopeDeleteImpact.runtime":
    "This secret has global runtime scope. After deletion, no session or project can reference it.",
  "keychain.scopeDeleteImpact.context":
    "This secret is scoped to a project. After deletion, sessions in that project can no longer reference it.",
  "keychain.scopeDeleteImpact.session":
    "This secret is scoped to a single session. After deletion, later commands in that session can no longer reference it.",
  "keychain.scopeDeleteImpact.objective":
    "This secret is scoped to a specific objective. After deletion, later runs for that objective can no longer reference it.",
  "keychain.scopeDeleteImpact.execution_target":
    "This secret is scoped to an execution node. After deletion, later runs on that node can no longer reference it.",

  "keychain.kind.api_key": "API key",
  "keychain.kind.password": "Password",
  "keychain.kind.token": "Access token",
  "keychain.kind.private_key": "Private key",
  "keychain.kind.other": "Secret credential",
  "keychain.kind.default": "Secret",

  "keychain.backend.macos_keychain": "macOS Keychain",
  "keychain.backend.windows_credential_manager": "Windows Credential Manager",
  "keychain.backend.morphz_env_file": "Protected env file",

  // KeychainWorkspace.tsx
  "keychain.title": "Keychain",
  "keychain.error.readFailed": "Unable to read Keychain right now.",
  "keychain.error.readUsageFailed": "Unable to read usage records right now.",
  "keychain.error.copyFailed": "Copy failed. Please copy it manually.",
  "keychain.error.saveFailed": "Save failed. Please try again.",
  "keychain.error.scanImportsFailed": "Failed to scan importable aliases.",
  "keychain.error.importFailed": "Import failed. Please try again.",
  "keychain.error.deleteFailed": "Delete failed. Please try again.",
  "keychain.error.invalidAlias":
    "Aliases must start with a letter or underscore and contain only letters, digits, and underscores (max 128 chars).",
  "keychain.error.valueRequired": "Enter a secret value.",
  "keychain.error.scopeIdRequired": "Select or enter the scope target to bind.",

  "keychain.action.refresh": "Refresh",
  "keychain.action.refreshAria": "Refresh Keychain",
  "keychain.action.import": "Import",
  "keychain.action.importing": "Importing…",
  "keychain.action.addSecret": "Add secret",
  "keychain.action.addFirstSecret": "Add first secret",
  "keychain.action.loadMore": "Load more",
  "keychain.action.loading": "Loading…",
  "keychain.action.list": "List",
  "keychain.action.rotateValue": "Update value",
  "keychain.action.delete": "Delete",
  "keychain.action.deleting": "Deleting…",
  "keychain.action.confirmDelete": "Confirm delete",
  "keychain.action.copyAliasAria": "Copy alias",
  "keychain.action.copyRefAria": "Copy secret reference",
  "keychain.action.refreshUsageAria": "Refresh usage records",
  "keychain.action.close": "Close",
  "keychain.action.cancel": "Cancel",
  "keychain.action.saving": "Saving…",
  "keychain.action.saveSecurely": "Save securely",
  "keychain.action.hideValue": "Hide secret value",
  "keychain.action.showValue": "Show secret value",

  "keychain.notice.copiedAlias": "Secret alias copied.",
  "keychain.notice.copiedRef": "Secret reference copied.",
  "keychain.notice.created": "Saved secret \"{name}\" securely.",
  "keychain.notice.rotated": "Updated secret \"{name}\".",
  "keychain.notice.imported": "Imported secret \"{name}\".",
  "keychain.notice.deleted": "Deleted \"{name}\" from Keychain.",

  "keychain.forbidden.title": "Only the workspace owner can manage Keychain",
  "keychain.forbidden.desc":
    "Secret values stay exclusively under the owner's control and are never exposed to collaborators, shared members, or background tasks.",

  "keychain.sidebar.aria": "Secrets list",
  "keychain.sidebar.searchPlaceholder": "Search alias or scope",
  "keychain.sidebar.searchAria": "Search secrets",
  "keychain.sidebar.filterAria": "Filter by scope",
  "keychain.sidebar.loading": "Loading secrets…",
  "keychain.sidebar.empty": "No secrets saved yet",
  "keychain.sidebar.noMatch": "No matching secrets",

  "keychain.detail.aria": "Secret details",
  "keychain.detail.trustBanner":
    "Keychain stores and displays only aliases and references. Plaintext values are never echoed to the UI, chat, or model context.",
  "keychain.detail.aliasLabel": "Environment variable alias",
  "keychain.detail.refLabel": "Secure reference",
  "keychain.detail.scopeLabel": "Scope",
  "keychain.detail.backendLabel": "Storage backend",
  "keychain.detail.createdAtLabel": "Created",
  "keychain.detail.updatedAtLabel": "Updated",
  "keychain.detail.usageAria": "Recent usage",
  "keychain.detail.usageTitle": "Recent usage",
  "keychain.detail.usageLoading": "Loading usage records…",
  "keychain.detail.usageEmpty":
    "No usage for this secret in the latest 50 global audit entries.",
  "keychain.detail.usageTarget": "Node {id}",
  "keychain.detail.usageSession": "Session {id}",
  "keychain.detail.emptyTitle": "Select a secret to view details",
  "keychain.detail.emptyDesc":
    "All values are stored in the system keychain or protected managed storage and can be updated or deleted at any time.",

  "keychain.editor.rotateTitle": "Update secret: {name}",
  "keychain.editor.createTitle": "Add secret",
  "keychain.editor.description":
    "The secret value is written directly to protected storage and will not be shown again.",
  "keychain.editor.aliasLabel": "Environment variable alias",
  "keychain.editor.aliasPlaceholder": "e.g. OPENAI_API_KEY",
  "keychain.editor.newValueLabel": "New secret value",
  "keychain.editor.valueLabel": "Secret value",
  "keychain.editor.valuePlaceholder": "Paste or enter secret value",
  "keychain.editor.revealWarning":
    "Warning: toggling this will display the plaintext secret on screen.",
  "keychain.editor.scopeIdLabel": "Bound object ID",
  "keychain.editor.scopeLoading": "Loading…",
  "keychain.editor.scopeSelectPlaceholder": "Select…",
  "keychain.editor.scopeOptionsLoading": "Loading options…",
  "keychain.editor.scopeIdPlaceholder": "Enter object ID",

  "keychain.import.title": "Import existing secret aliases",
  "keychain.import.description":
    "Scans alias names only and registers them as Keychain metadata. No plaintext value is ever displayed.",
  "keychain.import.sourceBackendLabel": "Source backend",
  "keychain.import.loading": "Scanning importable aliases…",
  "keychain.import.empty": "No unmanaged aliases found in this backend.",

  "keychain.delete.title": "Delete secret \"{name}\"?",
  "keychain.delete.warning":
    "This removes only the record in Morphz local/managed storage and does not revoke the credential at the external provider.",

  // SecretInputApprovalCard.tsx
  "keychain.approval.scopeTarget": "Current execution node",
  "keychain.approval.valueRequired": "Enter the secret value to save.",
  "keychain.approval.submittingProvide":
    "Saving securely to Keychain and continuing…",
  "keychain.approval.submittingExisting":
    "Confirming use of the existing secret…",
  "keychain.approval.readyNotice":
    "Secret is ready. The agent will continue executing.",
  "keychain.approval.saveFailed": "Failed to save secret. Please try again.",
  "keychain.approval.denying": "Denying this secret request…",
  "keychain.approval.denied": "Denied this secret request.",
  "keychain.approval.denyFailed":
    "Could not submit denial. Please try again.",
  "keychain.approval.inspectExecution": "Inspect execution",
  "keychain.approval.titleWithLabel": "Secure input required: {label}",
  "keychain.approval.titleDefault": "Secure secret input required",
  "keychain.approval.replaceBadge": "Update recommended",
  "keychain.approval.trustNote":
    "Plaintext is written directly to Keychain and never enters chat history or the model.",
  "keychain.approval.readonlyNote":
    "Only the workspace owner can provide secrets securely.",
  "keychain.approval.deny": "Deny",
  "keychain.approval.modeLegend": "Choose how to provide the secret",
  "keychain.approval.useExisting": "Use saved secret",
  "keychain.approval.scopeNotCovered":
    " · Current scope is not covered; overwrite or adjust scope",
  "keychain.approval.provideNew": "Enter a new value and save",
  "keychain.approval.valueFieldLabel": "{name} value",
  "keychain.approval.valueHint":
    "After saving, it is referenced only by its environment variable alias and never shown again.",
  "keychain.approval.submitting": "Processing…",
  "keychain.approval.confirmUseExisting": "Use existing and continue",
  "keychain.approval.saveAndContinue": "Save securely and continue",
};
