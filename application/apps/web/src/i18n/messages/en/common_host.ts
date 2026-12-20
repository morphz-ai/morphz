import type { common_hostZh } from "../zh/common_host.js";

export const common_hostEn: Readonly<Record<keyof typeof common_hostZh, string>> = {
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
  };
