import {
  dispatch,
  viewTab,
  allowed,
  origin,
  forTab,
  human,
  offer,
  disconnect,
} from "./driver.js";
import { extensionBinding } from "../../packages/core/src/browser-extension.ts";
import { nativeLink } from "./native.js";
import { operatorChannel } from "./operator.js";
import {
  enqueueAccess,
  pendingAccess,
  dismissAccess,
} from "./access-requests.js";
const db = chrome.storage.session,
  local = chrome.storage.local;
const access = (key) => db.get(key).then((x) => x[key]);
const active = new Map();
const profile = navigator.locks.request("morphz:profile", async () => {
  const { id } = await local.get("id");
  if (id) return id;
  const key = crypto.randomUUID();
  await local.set({ id: key });
  return key;
});
const isCenter = (url) => {
  try {
    const u = new URL(url);
    return (
      ["https://morphz.ai", "https://app.morphz.ai"].includes(u.origin) ||
      (u.protocol === "http:" &&
        ["localhost", "127.0.0.1"].includes(u.hostname))
    );
  } catch {
    return false;
  }
};
async function workspace(tab) {
  if (
    !isCenter(tab?.url) ||
    tab.incognito ||
    tab.url.includes("/browser-connector.html")
  )
    return;
  const [read] = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    world: "ISOLATED",
    func: () => sessionStorage.getItem("morphz:active-browser-workspace"),
  });
  if (read?.result) return extensionBinding.parse(JSON.parse(read.result));
}
function connectorAddress({ base, key }) {
  return (
    base + "/browser-connector.html#id=" + chrome.runtime.id + "&key=" + key
  );
}
async function isConnector(tabId, ticket) {
  // activeTab belongs to the conversation, not the pinned connector. The
  // release manifest deliberately doesn't request access to every tab's URL.
  const frame = await chrome.webNavigation
    .getFrame({ tabId, frameId: 0 })
    .catch(() => null);
  return !!ticket && frame?.url === connectorAddress(ticket);
}
async function pair(tab) {
  const value = await workspace(tab);
  if (!value) throw new Error("请先在 Morphz 打开已连接当前浏览器的对话。");
  const provider = value.binding.node_id;
  const previous = await access("node:" + provider);
  if (previous) {
    const ticket = await access("connector:" + previous);
    if (
      ticket?.base === origin(tab.url) &&
      (await isConnector(previous, ticket))
    ) {
      await chrome.tabs.update(previous, { active: true });
      return;
    }
  }
  const key = crypto.randomUUID();
  const page = await chrome.tabs.create({
    url: "about:blank",
    active: false,
    pinned: true,
  });
  const base = origin(tab.url);
  const addr = connectorAddress({ base, key });
  await db.set({
    ["connector:" + page.id]: { key, base, value },
    ["node:" + provider]: page.id,
    current: provider,
  });
  await chrome.tabs.update(page.id, { url: addr });
}
async function forget(tabId, close) {
  const key = "connector:" + tabId;
  const known = await access(key);
  if (!known) return;
  const node = known.value.binding.node_id;
  await db.remove(key);
  if ((await access("node:" + node)) === tabId) {
    await db.remove("node:" + node);
    if ((await access("current")) === node) await db.remove("current");
    const owner = active.get(node);
    if (owner?.tabId === tabId) owner.close();
  }
  if (close && (await isConnector(tabId, known)))
    await chrome.tabs.remove(tabId);
}
chrome.tabs.onRemoved.addListener((id) => void forget(id, false));

export function serve(port, provider, identity, center) {
  const jobs = new Map();
  let live = true;
  function cleanup() {
    if (!live) return;
    live = false;
    for (const v of jobs.values()) v.close.abort();
    jobs.clear();
    if (active.get(provider)?.port === port) {
      active.delete(provider);
      disconnect(provider);
    }
    identity.operator?.close();
  }
  port.onDisconnect.addListener(cleanup);
  port.onMessage.addListener((msg) => {
    if (!live) return;
    if (msg && Object.hasOwn(msg, "operatorCredential")) {
      if (identity.active()) identity.operator?.update(msg.operatorCredential);
      return;
    }
    if (msg?.ready) {
      void db.set({ current: provider });
      return;
    }
    if (msg?.leave) {
      if (port.sender?.tab) void forget(port.sender.tab.id, true);
      return;
    }
    if (!msg || !/^[a-f0-9-]{36}$/.test(msg.id)) return;
    const { id, request } = msg;
    const saved = jobs.get(id);
    if (saved) {
      if (msg.cancel) saved.close.abort();
      else if (msg.part != null || msg.offset != null) saved.reply?.(msg);
      return;
    }
    if (!request || !identity.active()) return;
    // Standalone control uses a separate, extension-internal port.
    // An external page can never send a viewer command or receive its frame.
    const native = provider === null && !!identity.accepts;
    if (!native && Object.hasOwn(request, "viewer"))
      return port.postMessage({
        id,
        result: { rejected: true, reason: "invalid_channel" },
      });
    const viewer = native && request.viewer;
    if (
      (identity.accepts
        ? !identity.accepts(request)
        : request.owner?.target !== provider) ||
      (!viewer &&
        (!origin(request.task?.site) ||
          request.task.site === center ||
          request.task.site !== origin(request.task.site)))
    )
      return port.postMessage({
        id,
        result: { rejected: true, reason: "site_or_node_mismatch" },
      });
    const controller = new AbortController();
    const item = { close: controller };
    jobs.set(id, item);
    const send = (message) =>
      new Promise((resolve, reject) => {
        const stop = () => reject(new Error("cancelled"));
        controller.signal.throwIfAborted();
        controller.signal.addEventListener("abort", stop, { once: true });
        item.reply = (answer) => {
          controller.signal.removeEventListener("abort", stop);
          delete item.reply;
          resolve(answer);
        };
        port.postMessage({ id, ...message });
      });
    const stream = {
      native,
      standalone: !!identity.operator,
      input: msg.input,
      pull: (n) => send({ pull: n }),
      write: (d) => send(d),
    };
    void (async () => {
      let result;
      try {
        result = viewer
          ? await viewTab(request, controller.signal)
          : await dispatch(request, await profile, stream, controller);
        if (
          live &&
          identity.active() &&
          ["grant_required", "download_grant_required"].includes(result.reason)
        ) {
          await enqueueAccess(
            request.task.site,
            result.reason === "download_grant_required",
          );
        }
      } catch {
        result = { rejected: true, reason: "invalid_or_unavailable" };
      } finally {
        jobs.delete(id);
      }
      if (live && identity.active()) port.postMessage({ id, result });
    })();
  });
  // Calling disconnect() notifies the other end only.
  return () => {
    cleanup();
    port.disconnect();
  };
}
chrome.runtime.onConnectExternal.addListener((port) => {
  const sender = port.sender,
    tab = sender?.tab;
  if (!tab || sender.frameId !== 0 || !isCenter(sender.url) || tab.incognito)
    return port.disconnect();

  let disconnected = false;
  port.onDisconnect.addListener(() => {
    disconnected = true;
  });
  void (async () => {
    const key = "connector:" + tab.id;
    const ticket = await access(key);
    if (
      disconnected ||
      !ticket ||
      sender.origin !== ticket.base ||
      sender.url !== connectorAddress(ticket) ||
      !sender.documentId ||
      port.name !== "workspace-" + ticket.key
    )
      throw new Error();
    const target = ticket.value.binding.node_id;
    if (
      (await access("node:" + target)) !== tab.id ||
      disconnected ||
      active.has(target)
    )
      throw new Error();
    const close = serve(
      port,
      target,
      {
        active: () => active.get(target)?.port === port,
        operator: operatorChannel(target, sender, ticket.key),
      },
      ticket.base,
    );
    active.set(target, { port, close, tabId: tab.id });
    try {
      port.postMessage(ticket.value);
    } catch {
      close();
    }
  })().catch(() => port.disconnect());
});
const mac = nativeLink(profile, serve, disconnect);
chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (
    sender.id !== chrome.runtime.id ||
    sender.url !== chrome.runtime.getURL("popup.html") ||
    sender.tab?.incognito
  )
    return;
  void (async () => {
    const tab = Number.isSafeInteger(msg.tab)
      ? await chrome.tabs.get(msg.tab).catch(() => null)
      : null;
    const center = isCenter(tab?.url),
      site = origin(tab?.url);
    const current = await access("current");
    const candidate = center ? await workspace(tab).catch(() => null) : null;
    const target = candidate?.binding.node_id ?? current;
    const connector = target && (await access("node:" + target));
    const p = tab && (await forTab(tab.id));
    switch (msg.type) {
      case "pair-mac":
        return mac.connect(msg.code);
      case "unpair-mac":
        return mac.unlink();
      case "offer-mac": {
        const n = await mac.status();
        if (!center && n.target) return offer(tab.id, n.target, site);
        break;
      }
      case "status":
        return {
          mac: await mac.status(),
          profile: await profile,
          canPair: !!candidate,
          center,
          connected: active.has(target),
          connector,
          page: p && { status: p.controller, reason: p.reason },
          site,
          permitted: site && !center && (await allowed(site)),
          pending: await pendingAccess(),
        };
      case "pair":
        return pair(tab);
      case "disconnect":
        if (connector) return forget(connector, true);
        break;
      case "clear":
        return dismissAccess(msg.requestId);
      case "offer":
        if (!center && target && active.has(target))
          return offer(tab.id, target, site);
        break;
      case "take":
      case "give":
      case "stop":
        if (p) return human(tab.id, msg.type);
        break;
    }
    throw new Error("当前页面不支持此操作。");
  })()
    .then((data) => reply({ ok: true, data }))
    .catch((error) => reply({ ok: false, error: error.message }));
  return true;
});
