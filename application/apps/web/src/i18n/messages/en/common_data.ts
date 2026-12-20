import type { common_dataZh } from "../zh/common_data.js";

export const common_dataEn: Readonly<Record<keyof typeof common_dataZh, string>> = {
    "common_data.appNotReady": "The app is not ready yet. Please try again later.",
    "common_data.appView.unavailable":
      "The original app window is unavailable or you do not have access.",
    "common_data.appView.changed":
      "The app window has changed. Refresh and try again.",
    "common_data.bookmark.notConnected":
      "Browser bookmarks are not connected to the new data model yet.",
    "common_data.operation.identitySwitched":
      "Your identity has changed. The action was not sent.",
    "common_data.operation.identityChanged":
      "Your identity has changed. The action was not sent.",
    "common_data.cognitiveApp.cancelled":
      "The request was cancelled; committed actions will not be rolled back. Please verify the original action.",
    "common_data.cognitiveApp.identityNotReady":
      "Your current identity is not ready yet. Please reload the app catalog.",
    "common_data.cognitiveApp.invalidRequest": "Invalid request format.",
    "common_data.cognitiveApp.operationPending":
      "An app management action is still pending. Please verify the original action first.",
    "common_data.cognitiveApp.invalidResponse": "Invalid app response format.",
    "common_data.cognitiveConnection.retryCorrupted":
      "The connection retry record is corrupted. The connection request was not prepared.",
    "common_data.cognitiveConnection.retryTargetMismatch":
      "The connection retry record does not match the original target. The connection request was not prepared.",
    "common_data.cognitiveConnection.identityNotReady":
      "The connection identity is not ready yet. The connection request was not prepared.",
    "common_data.cognitiveConnection.windowIdentityChanged":
      "The connection window identity has changed. The connection request was not prepared.",
    "common_data.cognitiveConnection.retryDigestMismatch":
      "The connection retry record digest does not match. The connection request was not prepared.",
    "common_data.cognitiveConnection.retrySaveFailed":
      "Could not save the connection retry identifier. The connection request was not prepared.",
    "common_data.cognitiveConnection.retryChangedDuringPrepare":
      "The connection retry record changed while preparing. The connection request was not prepared.",
    "common_data.cognitiveConnection.retryChangedDuringVerify":
      "The connection retry record changed while verifying. The connection request was not prepared.",
    "common_data.cognitiveConnection.retryReplaced":
      "The connection retry record was replaced by another attempt. The original record was not cleared.",
    "common_data.cognitiveConnection.notPrepared":
      "The connection request was not prepared.",
    "common_data.cognitiveInstall.retryCorrupted":
      "The installation retry record is corrupted. The installation request was not sent.",
    "common_data.cognitiveInstall.retryMismatch":
      "The installation retry record does not match the request. The installation request was not sent.",
    "common_data.cognitiveInstall.identityNotReady":
      "The installation identity is not ready yet. The installation request was not sent.",
    "common_data.cognitiveInstall.retrySaveFailed":
      "Could not save the installation retry identifier. The installation request was not sent.",
    "common_data.history.cursorStalled":
      "History pagination did not advance. Please try again.",
    "common_data.history.conversationChanged":
      "The chat was switched or updated. Please reopen the reference.",
    "common_data.history.referenceOlder":
      "The reference is in earlier history. Older messages have been loaded—click again to view the original.",
    "common_data.localBuiltinView.openUnsupported":
      "Opening non-built-in app windows locally is not supported.",
    "common_data.localBuiltinView.limitReached":
      "Maximum number of open app windows reached. Please close some windows first.",
    "common_data.localBuiltinView.saveUnsupported":
      "Saving state for non-built-in app windows locally is not supported.",
    "common_data.localBuiltinView.closeUnsupported":
      "Closing non-built-in app windows locally is not supported.",
    "common_data.input.identityChanged":
      "Your identity has changed. The message was not sent.",
    "common_data.input.sendFailedRetry": "Failed to send. Click to retry.",
    "common_data.input.sendFirstSavedFirst":
      "Please send the first saved message in this chat first.",
    "common_data.input.connectAgentRequired":
      "Connect an Agent before sending this locally saved message.",
    "common_data.savedInput.sendingLocked":
      "This message is sending and cannot be removed or edited.",
    "common_data.savedInput.handleLaterUnsentFirst":
      "Please handle later unsent messages in this chat first.",
    "common_data.object.annotationsIdentityChanged":
      "Your identity has changed. Annotations were not loaded.",
    "common_data.object.annotationsCursorStalled":
      "Annotation pagination cursor did not advance.",
    "common_data.object.annotationsLimitExceeded":
      "The number of annotations exceeds the current readable limit.",
    "common_data.object.relationsIdentityChanged":
      "Your identity has changed. Relations were not loaded.",
    "common_data.object.notAnnotatableOriginal":
      "The selected content is not an annotatable original. The annotation was not saved.",
    "common_data.scriptEditor.directoryChanged":
      "The script catalog has changed. Please try opening it again.",
    "common_data.scriptEditor.itemVersionMismatch":
      "Script item version mismatch. Please try again.",
    "common_data.scriptEditor.candidateMismatch":
      "Candidate draft identity mismatch. Please try again.",
    "common_data.scriptEditor.reviewMismatch":
      "Review note identity mismatch. Please try again.",
    "common_data.scriptEditor.exportMismatch":
      "Export record identity mismatch. Please try again.",
    "common_data.scriptEditor.contextVersionMismatch":
      "Script spec version mismatch. Please try again.",
    "common_data.scriptEditor.sourceTooLarge":
      "Source text is too large. Please split it into fewer episodes to export.",
    "common_data.scriptEditor.tooManyExportItems": "Too many items to export.",
    "common_data.task.identityChanged":
      "Your identity has changed. The task was not loaded.",
    "common_data.task.responsesIdentityChanged":
      "Your identity has changed. Unable to load task responses.",
  };
