// Available only inside the isolated test worker. No page or messaging endpoint.
import "../apps/browser-extension/background.js";
import {
  dispatch,
  forTab,
  detached,
  human,
  offer,
} from "../apps/browser-extension/driver.js";
const attach = chrome.debugger.attach.bind(chrome.debugger);
let count = 0;
chrome.debugger.attach = (...args) => {
  count++;
  return attach(...args);
};
globalThis.qa = {
  forTab,
  human,
  offer,
  async detach(tabId) {
    await chrome.debugger.detach({ tabId });
    // Chrome does not deliver onDetach to the caller of detach().
    await detached({ tabId }, "canceled_by_user");
  },
  calls: () => count,
  run: (request) => dispatch(request, "fixture", {}, new AbortController()),
};
