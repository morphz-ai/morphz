import { defineMessages } from "../types.js";

export const common_dataMessages = defineMessages({
  zh: {
    "common_data.appNotReady": "应用尚未就绪，请稍后重试。",
    "common_data.appView.unavailable": "原应用窗口已不可用或无访问权限。",
    "common_data.appView.changed": "应用窗口已变化，请刷新后重试。",
    "common_data.bookmark.notConnected": "浏览器收藏尚未接通新数据模型。",
    "common_data.operation.identitySwitched": "身份已切换，操作未发送。",
    "common_data.operation.identityChanged": "身份已变化，操作未发送。",
    "common_data.cognitiveApp.cancelled":
      "请求已取消；已提交的操作不会回滚，请核对原操作。",
    "common_data.cognitiveApp.identityNotReady":
      "当前身份尚未就绪，请重新读取应用目录。",
    "common_data.cognitiveApp.invalidRequest": "请求格式无效。",
    "common_data.cognitiveApp.operationPending":
      "应用管理操作尚未完成，请先核对原操作。",
    "common_data.cognitiveApp.invalidResponse": "应用响应格式无效。",
    "common_data.cognitiveConnection.retryCorrupted":
      "连接重试记录已损坏，未准备连接请求。",
    "common_data.cognitiveConnection.retryTargetMismatch":
      "连接重试记录与原目标不一致，未准备连接请求。",
    "common_data.cognitiveConnection.identityNotReady":
      "连接身份尚未就绪，未准备连接请求。",
    "common_data.cognitiveConnection.windowIdentityChanged":
      "连接窗口身份已变化，未准备连接请求。",
    "common_data.cognitiveConnection.retryDigestMismatch":
      "连接重试记录的完整摘要不一致，未准备连接请求。",
    "common_data.cognitiveConnection.retrySaveFailed":
      "无法保存连接重试标识，未准备连接请求。",
    "common_data.cognitiveConnection.retryChangedDuringPrepare":
      "连接重试记录在准备期间变化，未准备连接请求。",
    "common_data.cognitiveConnection.retryChangedDuringVerify":
      "连接重试记录在核验期间变化，未准备连接请求。",
    "common_data.cognitiveConnection.retryReplaced":
      "连接重试记录已被另一尝试替换，原记录未清理。",
    "common_data.cognitiveConnection.notPrepared": "未准备连接请求。",
    "common_data.cognitiveInstall.retryCorrupted":
      "安装重试记录已损坏，未发送安装请求。",
    "common_data.cognitiveInstall.retryMismatch":
      "安装重试记录与请求不一致，未发送安装请求。",
    "common_data.cognitiveInstall.identityNotReady":
      "安装身份尚未就绪，未发送安装请求。",
    "common_data.cognitiveInstall.retrySaveFailed":
      "无法保存安装重试标识，未发送安装请求。",
    "common_data.history.cursorStalled": "历史分页位置没有前进，请重试。",
    "common_data.history.conversationChanged":
      "对话已切换或更新，请重新打开引用。",
    "common_data.history.referenceOlder":
      "引用仍在更早的记录中；已加载旧消息，请再点一次查看原文。",
    "common_data.localBuiltinView.openUnsupported":
      "不支持在本地打开非内置应用窗口。",
    "common_data.localBuiltinView.limitReached":
      "打开的应用窗口已达上限，请先关闭部分窗口。",
    "common_data.localBuiltinView.saveUnsupported":
      "不支持在本地保存非内置应用窗口状态。",
    "common_data.localBuiltinView.closeUnsupported":
      "不支持在本地关闭非内置应用窗口。",
    "common_data.input.identityChanged": "身份已变化，消息未发送。",
    "common_data.input.sendFailedRetry": "发送失败，点击重试。",
    "common_data.input.sendFirstSavedFirst":
      "请先发送这段对话中已保存的第一条消息。",
    "common_data.input.connectAgentRequired":
      "连接 Agent 后才能发送这条本机保存的消息。",
    "common_data.savedInput.sendingLocked":
      "消息正在发送中，无法移除或编辑。",
    "common_data.savedInput.handleLaterUnsentFirst":
      "请先处理该对话中后续未发送的消息。",
    "common_data.object.annotationsIdentityChanged": "身份已变化，批注未读取。",
    "common_data.object.annotationsCursorStalled": "批注分页游标未推进。",
    "common_data.object.annotationsLimitExceeded":
      "批注数量超过当前可读取范围。",
    "common_data.object.relationsIdentityChanged": "身份已变化，关联未读取。",
    "common_data.object.notAnnotatableOriginal":
      "所选内容不是可批注的原件，未保存批注。",
    "common_data.scriptEditor.directoryChanged": "剧本目录已变化，请重试打开。",
    "common_data.scriptEditor.itemVersionMismatch": "剧本条目版本不一致，请重试。",
    "common_data.scriptEditor.candidateMismatch": "候选稿身份不一致，请重试。",
    "common_data.scriptEditor.reviewMismatch": "审阅意见身份不一致，请重试。",
    "common_data.scriptEditor.exportMismatch": "导出记录身份不一致，请重试。",
    "common_data.scriptEditor.contextVersionMismatch":
      "剧本规范版本不一致，请重试。",
    "common_data.scriptEditor.sourceTooLarge":
      "原文过大，请拆分为较少集数导出。",
    "common_data.scriptEditor.tooManyExportItems": "导出条目数量过多。",
    "common_data.task.identityChanged": "身份已变化，事项未读取。",
    "common_data.task.responsesIdentityChanged": "身份已变化，无法读取事项回应。",
  },
  en: {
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
  },
});
