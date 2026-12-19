import { defineMessages } from "../types.js";

export const common_hostMessages = defineMessages({
  zh: {
    "common_host.compose.scriptReferenceChanged":
      "剧本引用已有变化，请关闭后重新准备请求；原草稿保留。",
    "common_host.compose.existingUnsentInput":
      "输入框中已有未发送的内容或请求。请先处理原输入，再准备本次请求；这里填写的要求已保留。",
    "common_host.compose.referencedContentUnavailable": "引用的内容已不可用。",
    "common_host.compose.prepareFailed": "暂时无法准备输入，原草稿已保留。",

    "common_host.cognitive.inputScopeChanged":
      "输入工作范围已有变化，原草稿已保留。",
    "common_host.cognitive.existingSourceOrRequest":
      "原输入中已有来源或专用请求，请先处理原请求；原草稿已保留。",
    "common_host.cognitive.originalScopeChanged":
      "原件工作范围已有变化，原草稿已保留。",
    "common_host.cognitive.targetScopeMismatch":
      "应用目标与原件工作范围不一致，原草稿已保留。",
    "common_host.cognitive.invalidTargetOrScope":
      "应用目标或输入工作范围无效，原草稿已保留。",
    "common_host.cognitive.appScopeChanged":
      "应用工作范围已有变化，原草稿已保留。",
    "common_host.cognitive.differentAppSelected":
      "原输入已选择另一应用，原草稿已保留。",
    "common_host.cognitive.existingIntent":
      "原输入中已有专用意图，原草稿已保留。",
    "common_host.cognitive.invalidAppInputFormat":
      "应用输入格式无效，原草稿已保留。",
    "common_host.cognitive.bodyExceedsLimit":
      "追加后正文超过 30000 字，原草稿已保留。",
    "common_host.cognitive.differentOriginalOrVersion":
      "原输入已绑定不同原件或版本，原草稿已保留。",
    "common_host.cognitive.invalidSourceOrInput":
      "应用来源或输入格式无效，原草稿已保留。",
    "common_host.cognitive.invalidOriginalReference":
      "原件引用无效，原草稿已保留。",
    "common_host.cognitive.invalidOriginalScope":
      "原件工作范围无效，原草稿已保留。",
    "common_host.cognitive.invalidReadingLocation": "原件阅读位置无效。",
    "common_host.cognitive.originalReadCancelled": "原件读取已取消。",
    "common_host.cognitive.originalOwnerOrViewMismatch":
      "原件保存方或窗口范围不一致，结果已丢弃。",
    "common_host.cognitive.invalidOriginalData": "认知应用原件数据无效。",
    "common_host.cognitive.viewOrOwnerChanged":
      "应用窗口或保存方已有变化，请重新打开。",
    "common_host.cognitive.viewVerificationTimeout":
      "应用窗口状态核验超时，请重试。",
    "common_host.cognitive.viewVerificationFailed":
      "应用窗口状态无法核验，请重新打开。",
    "common_host.cognitive.invalidOpenData": "应用打开数据无效，结果未被采用。",
    "common_host.cognitive.viewOrOwnerChangedReselect":
      "应用窗口或保存方已有变化，请重新选择。",
    "common_host.cognitive.openCancelled": "应用打开已取消。",
    "common_host.cognitive.openLocationChanged":
      "应用打开位置已有变化，结果已丢弃。",
    "common_host.cognitive.viewLocationChanged":
      "应用窗口位置已有变化，请重新打开。",
    "common_host.cognitive.originalReadTimeout": "原件读取超时，请重试。",
    "common_host.cognitive.originalReadUnavailable": "原件暂时无法读取。",
    "common_host.cognitive.invalidReadingLocationReopen":
      "原件阅读位置无效，请重新打开历史引用。",
    "common_host.cognitive.originalReadScopeChanged":
      "原件读取范围已改变，请重新打开。",
    "common_host.cognitive.originalReadCancelledOrTimeout":
      "原件读取已取消或超时，请重试。",
    "common_host.cognitive.originalReadScopeChangedDiscarded":
      "原件读取范围已改变，结果已丢弃。",
    "common_host.cognitive.viewReadTimeout": "应用界面读取超时，请重试。",
    "common_host.cognitive.viewReadCancelled": "应用界面读取已取消。",
    "common_host.cognitive.viewReadUnavailable": "应用界面暂时无法读取。",
    "common_host.cognitive.invalidViewLocation":
      "应用窗口位置无效，请重新打开。",
    "common_host.cognitive.viewNotOpen": "此应用尚未打开界面。",
    "common_host.cognitive.viewClosed": "此应用窗口已关闭。",
    "common_host.cognitive.viewUnbound": "此应用窗口尚未绑定数据连接。",

    "common_host.conversation.messageSubmitting":
      "消息正在提交，请等待结果后整理草稿。",

    "common_host.inspector.publishedSummary": "已发布摘要",
    "common_host.inspector.annotations": "批注",
    "common_host.inspector.morphzInfo": "Morphz 信息",
    "common_host.inspector.originalMessageUnavailable": "原消息暂时无法读取。",
    "common_host.inspector.originalMessageNotLoaded":
      "原消息暂时不在已加载的记录中。",

    "common_host.persistence.settingsFailed": "设置暂时无法持久保存。",
    "common_host.persistence.positionFailed": "当前位置暂时无法持久保存。",
    "common_host.persistence.recentFailed":
      "最近打开记录暂时无法保存，内容不受影响。",

    "common_host.navigation.locationUnavailable": "原位置已不可用或无访问权限。",
    "common_host.navigation.locationReadFailed": "原位置暂时无法读取。",
    "common_host.navigation.scriptResultUnavailable":
      "剧本结果已不可用或无访问权限。",
    "common_host.navigation.contentReadFailed":
      "内容暂时无法读取，请检查连接或访问权限后重试。",
    "common_host.navigation.quoteVersionMismatch":
      "引用与当前原件版本不一致，请重新搜索后再试。",
    "common_host.navigation.scriptVersionOpenFromHistory":
      "剧本版本请从剧本的历史记录打开，未跳转到当前版。",
    "common_host.navigation.objectReadFailed":
      "对象暂时无法读取，请检查连接或访问权限后重试。",
    "common_host.navigation.contentOpenFailed": "内容暂时无法打开，请重试。",
    "common_host.navigation.browserOpenFailed": "浏览器未能打开。",
  },
  en: {
    "common_host.compose.scriptReferenceChanged":
      "The script reference has changed. Close this dialog and prepare the request again; your draft was kept.",
    "common_host.compose.existingUnsentInput":
      "There is already unsent content or a request in the input box. Handle it before preparing this request; your instructions here were kept.",
    "common_host.compose.referencedContentUnavailable":
      "The referenced content is no longer available.",
    "common_host.compose.prepareFailed":
      "Unable to prepare input right now. Your draft was kept.",

    "common_host.cognitive.inputScopeChanged":
      "The input scope has changed. Your draft was kept.",
    "common_host.cognitive.existingSourceOrRequest":
      "The existing input already has a source or specialized request. Handle it first; your draft was kept.",
    "common_host.cognitive.originalScopeChanged":
      "The original item's scope has changed. Your draft was kept.",
    "common_host.cognitive.targetScopeMismatch":
      "The application target does not match the original item's scope. Your draft was kept.",
    "common_host.cognitive.invalidTargetOrScope":
      "The application target or input scope is invalid. Your draft was kept.",
    "common_host.cognitive.appScopeChanged":
      "The application scope has changed. Your draft was kept.",
    "common_host.cognitive.differentAppSelected":
      "Another application is already selected in the existing input. Your draft was kept.",
    "common_host.cognitive.existingIntent":
      "The existing input already has a specialized intent. Your draft was kept.",
    "common_host.cognitive.invalidAppInputFormat":
      "The application input format is invalid. Your draft was kept.",
    "common_host.cognitive.bodyExceedsLimit":
      "Appending this text would exceed 30,000 characters. Your draft was kept.",
    "common_host.cognitive.differentOriginalOrVersion":
      "The existing input is bound to a different original item or version. Your draft was kept.",
    "common_host.cognitive.invalidSourceOrInput":
      "The application source or input format is invalid. Your draft was kept.",
    "common_host.cognitive.invalidOriginalReference":
      "The original item reference is invalid. Your draft was kept.",
    "common_host.cognitive.invalidOriginalScope":
      "The original item's scope is invalid. Your draft was kept.",
    "common_host.cognitive.invalidReadingLocation":
      "The reading location for the original item is invalid.",
    "common_host.cognitive.originalReadCancelled":
      "Reading the original item was cancelled.",
    "common_host.cognitive.originalOwnerOrViewMismatch":
      "The original item's owner or window scope does not match. The result was discarded.",
    "common_host.cognitive.invalidOriginalData":
      "The cognitive application's original item data is invalid.",
    "common_host.cognitive.viewOrOwnerChanged":
      "The application window or its owner has changed. Please reopen it.",
    "common_host.cognitive.viewVerificationTimeout":
      "Verifying the application window state timed out. Please try again.",
    "common_host.cognitive.viewVerificationFailed":
      "Unable to verify the application window state. Please reopen it.",
    "common_host.cognitive.invalidOpenData":
      "The application launch data is invalid. The result was not used.",
    "common_host.cognitive.viewOrOwnerChangedReselect":
      "The application window or its owner has changed. Please choose again.",
    "common_host.cognitive.openCancelled":
      "Opening the application was cancelled.",
    "common_host.cognitive.openLocationChanged":
      "The application launch location has changed. The result was discarded.",
    "common_host.cognitive.viewLocationChanged":
      "The application window location has changed. Please reopen it.",
    "common_host.cognitive.originalReadTimeout":
      "Reading the original item timed out. Please try again.",
    "common_host.cognitive.originalReadUnavailable":
      "The original item cannot be read right now.",
    "common_host.cognitive.invalidReadingLocationReopen":
      "The reading location for the original item is invalid. Please reopen the historical reference.",
    "common_host.cognitive.originalReadScopeChanged":
      "The reading scope for the original item has changed. Please reopen it.",
    "common_host.cognitive.originalReadCancelledOrTimeout":
      "Reading the original item was cancelled or timed out. Please try again.",
    "common_host.cognitive.originalReadScopeChangedDiscarded":
      "The reading scope for the original item has changed. The result was discarded.",
    "common_host.cognitive.viewReadTimeout":
      "Loading the application view timed out. Please try again.",
    "common_host.cognitive.viewReadCancelled":
      "Loading the application view was cancelled.",
    "common_host.cognitive.viewReadUnavailable":
      "The application view cannot be loaded right now.",
    "common_host.cognitive.invalidViewLocation":
      "The application window location is invalid. Please reopen it.",
    "common_host.cognitive.viewNotOpen":
      "This application has not opened a view yet.",
    "common_host.cognitive.viewClosed": "This application window is closed.",
    "common_host.cognitive.viewUnbound":
      "This application window is not bound to a data connection yet.",

    "common_host.conversation.messageSubmitting":
      "A message is currently being submitted. Wait for the result before organizing drafts.",

    "common_host.inspector.publishedSummary": "Published summary",
    "common_host.inspector.annotations": "Annotations",
    "common_host.inspector.morphzInfo": "Morphz Info",
    "common_host.inspector.originalMessageUnavailable":
      "The original message cannot be read right now.",
    "common_host.inspector.originalMessageNotLoaded":
      "The original message is not in the currently loaded records.",

    "common_host.persistence.settingsFailed":
      "Settings cannot be saved persistently right now.",
    "common_host.persistence.positionFailed":
      "Your current location cannot be saved persistently right now.",
    "common_host.persistence.recentFailed":
      "Recently opened items cannot be saved right now. Your content is unaffected.",

    "common_host.navigation.locationUnavailable":
      "The original location is unavailable or you do not have access.",
    "common_host.navigation.locationReadFailed":
      "The original location cannot be read right now.",
    "common_host.navigation.scriptResultUnavailable":
      "The script result is unavailable or you do not have access.",
    "common_host.navigation.contentReadFailed":
      "This content cannot be read right now. Check your connection or permissions and try again.",
    "common_host.navigation.quoteVersionMismatch":
      "The citation does not match the current version of the original item. Search again and retry.",
    "common_host.navigation.scriptVersionOpenFromHistory":
      "Open script versions from the script's history. Did not jump to the current version.",
    "common_host.navigation.objectReadFailed":
      "This object cannot be read right now. Check your connection or permissions and try again.",
    "common_host.navigation.contentOpenFailed":
      "This content cannot be opened right now. Please try again.",
    "common_host.navigation.browserOpenFailed": "Failed to open the browser.",
  },
});
