// Available only inside the isolated test worker. No page or messaging endpoint.
import { serve } from "../apps/browser-extension/background.js";
import {
  dispatch,
  viewTab,
  forTab,
  detached,
  permissionRemoved,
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
  // Use the real grant handling path without asking the host machine for
  // browser permissions. No native connection is opened.
  sendBrowserJob(request) {
    return new Promise((resolve) => {
      let deliver;
      const port = {
        onMessage: {
          addListener(fn) {
            deliver = fn;
          },
        },
        onDisconnect: { addListener() {} },
        postMessage({ result }) {
          resolve(result);
        },
      };
      serve(port, request.owner.target, { active: () => true });
      deliver({ id: crypto.randomUUID(), request });
    });
  },
  forTab,
  human,
  offer,
  view: (request) => viewTab(request, new AbortController().signal),
  async detach(tabId) {
    await chrome.debugger.detach({ tabId });
    // Chrome does not deliver onDetach to the caller of detach().
    await detached({ tabId }, "canceled_by_user");
  },
  async revokeOrigin(origin) {
    const check = chrome.permissions.contains.bind(chrome.permissions);
    chrome.permissions.contains = (args) =>
      args.origins?.includes(origin) ? Promise.resolve(false) : check(args);
    try {
      await permissionRemoved();
    } finally {
      chrome.permissions.contains = check;
    }
  },
  calls: () => count,
  run: (request) =>
    dispatch(request, "fixture", { native: true }, new AbortController()),
};
