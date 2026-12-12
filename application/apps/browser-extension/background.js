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
// Selection belongs to one live connection. A new port or a new online
// period on the same port must never inherit a previous popup's gesture.
let native;
function changed() {
  void chrome.runtime
    .sendMessage({ type: "destinations-changed" })
    .catch(() => {});
}
const nameOf = (value) =>
  typeof value === "string"
    ? value
        .normalize("NFC")
        .replace(/[\p{Cc}\p{Bidi_Control}]/gu, "")
        .replace(/\s+/gu, " ")
        .trim()
        .slice(0, 60)
    : "";
const nameKey = (name) => "workspace-name:" + name.toLowerCase();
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
    func: () => {
      const key = "morphz:active-browser-workspace";
      return [
        sessionStorage.getItem(key),
        sessionStorage.getItem(key + ":title"),
      ];
    },
  });
  if (!read?.result?.[0]) return;
  const value = extensionBinding.parse(JSON.parse(read.result[0]));
  let name = "";
  try {
    const hint = JSON.parse(read.result[1]);
    if (hint?.scope === value.scope) name = nameOf(hint.title);
  } catch {}
  return { value, name: name || "浏览器工作区" };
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
async function pair(tab, selection) {
  const { value } = (await workspace(tab)) ?? {};
  if (!value || value.binding.node_id !== selection?.target)
    throw new Error("当前对话已变化，请重新打开扩展。");
  const name = nameOf(selection.name);
  if (!name) throw new Error("请输入工作区名称。");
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
    if (ticket) await forgetLocked(previous, false);
  }
  const named = await access(nameKey(name));
  if (named) {
    const ticket = await access("connector:" + named);
    if (
      ticket &&
      (active.has(ticket.value.binding.node_id) ||
        (await isConnector(named, ticket)))
    )
      throw new Error("已有同名工作区，请换个便于辨认的名称。");
    if (ticket) await forgetLocked(named, false);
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
    ["connector:" + page.id]: { key, base, value, name },
    ["node:" + provider]: page.id,
    [nameKey(name)]: page.id,
  });
  await chrome.tabs.update(page.id, { url: addr });
}
function forget(tabId, close) {
  return navigator.locks.request("morphz:pair", () =>
    forgetLocked(tabId, close),
  );
}
async function forgetLocked(tabId, close) {
  const key = "connector:" + tabId;
  const known = await access(key);
  if (!known) return;
  const node = known.value.binding.node_id;
  if (known.name && (await access(nameKey(known.name))) === tabId)
    await db.remove(nameKey(known.name));
  await db.remove(key);
  if ((await access("node:" + node)) === tabId) {
    await db.remove("node:" + node);
    const owner = active.get(node);
    if (owner?.tabId === tabId) owner.close();
  }
  if (close && (await isConnector(tabId, known)))
    await chrome.tabs.remove(tabId);
}
chrome.tabs.onRemoved.addListener((id) => void forget(id, false));

export function serve(port, provider, identity, center) {
  const jobs = new Map();
  if (provider === null) {
    native = { port, id: crypto.randomUUID() };
    changed();
  }
  let live = true;
  function cleanup() {
    if (!live) return;
    live = false;
    for (const v of jobs.values()) v.close.abort();
    jobs.clear();
    if (active.get(provider)?.port === port) {
      active.delete(provider);
      disconnect(provider);
      changed();
    }
    if (native?.port === port) {
      native = undefined;
      changed();
    }
    identity.operator?.close();
  }
  port.onDisconnect.addListener(cleanup);
  port.onMessage.addListener((msg) => {
    if (!live) return;
    if (msg && Object.hasOwn(msg, "operatorCredential")) {
      if (identity.active()) identity.operator?.update(msg.operatorCredential);
      const entry = active.get(provider);
      if (entry?.port === port && entry.id && msg.operatorCredential === null) {
        entry.id = undefined;
        changed();
      }
      return;
    }
    if (msg?.ready) {
      const entry = active.get(provider);
      if (entry?.port === port && !entry.id) {
        entry.id = crypto.randomUUID();
        changed();
      }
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
    const paired = provider === null && !!identity.accepts;
    if (!paired && Object.hasOwn(request, "viewer"))
      return port.postMessage({
        id,
        result: { rejected: true, reason: "invalid_channel" },
      });
    const viewer = paired && request.viewer;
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
    if (
      paired &&
      native?.port === port &&
      native.target !== request.owner.target
    ) {
      native.target = request.owner.target;
      native.id = crypto.randomUUID();
      changed();
    }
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
      native: paired,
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
    active.set(target, { port, close, tabId: tab.id, name: ticket.name });
    try {
      port.postMessage(ticket.value);
    } catch {
      close();
    }
  })().catch(() => port.disconnect());
});
const mac = nativeLink(profile, serve, disconnect);
async function handoff(tab, site, selection) {
  const { id, target, documentId } = selection ?? {};
  const stale = () => {
    throw new Error("页面或连接已变化，请核对交接位置后重试。");
  };
  if (
    !tab?.active ||
    tab.incognito ||
    !id ||
    !target ||
    !documentId ||
    !site ||
    site !== selection.site
  )
    stale();
  const local = id === native?.id;
  if (local) {
    if ((await mac.status()).target !== target) stale();
  } else {
    const route = active.get(target);
    if (!route?.name || route.id !== id) stale();
    const ticket = await access("connector:" + route.tabId);
    if (
      ticket?.value.binding.node_id !== target ||
      !(await isConnector(route.tabId, ticket)) ||
      !(await chrome.tabs.get(route.tabId)).pinned
    )
      stale();
  }
  return offer(tab.id, target, site, (doc) => {
    if (
      documentId !== doc ||
      (local
        ? native?.id !== id || native.target !== target
        : active.get(target)?.id !== id)
    )
      stale();
  });
}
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
    if (tab?.incognito) throw new Error("无法交接隐身窗口。");
    const candidate =
      center && ["status", "disconnect"].includes(msg.type)
        ? await workspace(tab).catch(() => null)
        : null;
    const target = candidate?.value.binding.node_id;
    // Only the originating conversation or its own pinned connector may
    // disconnect a workspace. External pages have no implicit destination.
    const connector = target
      ? await access("node:" + target)
      : center && tab.url.includes("/browser-connector.html")
        ? tab.id
        : undefined;
    const ticket = connector && (await access("connector:" + connector));
    const p = tab && (await forTab(tab.id));
    switch (msg.type) {
      case "pair-mac":
        return mac.connect(msg.code);
      case "unpair-mac":
        return mac.unlink();
      case "status": {
        const macStatus = await mac.status();
        const external = site && !center && !p;
        const permitted = !!(external && (await allowed(site)));
        const frame =
          permitted &&
          (await chrome.webNavigation
            .getFrame({ tabId: tab.id, frameId: 0 })
            .catch(() => null));
        // Live ports already belong to this profile and service worker. Never
        // enumerate session storage, visit other tabs or ask a server for names.
        const choices = [];
        let connected = false;
        const canOffer = external && origin(frame?.url) === site;
        if (!center) {
          for (const [target, { name, id }] of active) {
            if (!id) continue;
            connected = true;
            if (!canOffer) break;
            if (name) choices.push({ id, target, label: "对话 · " + name });
          }
          if (
            canOffer &&
            macStatus.target &&
            native?.target === macStatus.target
          )
            choices.push({
              id: native.id,
              target: macStatus.target,
              label: "这台 Mac 上的任务",
            });
        }
        const route = ticket && active.get(ticket.value.binding.node_id);
        return {
          mac: macStatus,
          profile: await profile,
          canPair: !!candidate,
          pairing: candidate && { target, name: candidate.name },
          center,
          connected: center ? !!route?.id : connected,
          connector: ticket && connector,
          name: ticket?.name,
          choices,
          documentId: frame?.documentId,
          page: p && {
            status: p.controller,
            reason: p.reason,
            ...(p.reason === "login_required"
              ? { epoch: p.epoch, account: JSON.parse(p.owner)[3] }
              : {}),
          },
          site,
          permitted,
          pending: await pendingAccess(),
        };
      }
      case "pair":
        return navigator.locks.request("morphz:pair", () =>
          pair(tab, msg.selection),
        );
      case "disconnect":
        if (ticket && connector === msg.connector)
          return forget(connector, true);
        break;
      case "clear":
        return dismissAccess(msg.requestId);
      case "offer":
        if (!center && !p) return handoff(tab, site, msg.selection);
        break;
      case "take":
      case "give":
      case "stop":
        if (p) {
          if (
            msg.type === "give" &&
            (p.reason === "login_required" || msg.epoch != null)
          ) {
            if (
              p.reason !== "login_required" ||
              !msg.epoch ||
              msg.epoch !== p.epoch
            )
              throw new Error("页面已变化，请重新核对账号。");
            return human(tab.id, "give", msg.epoch);
          }
          return human(tab.id, msg.type);
        }
        break;
    }
    throw new Error("当前页面不支持此操作。");
  })()
    .then((data) => reply({ ok: true, data }))
    .catch((error) => reply({ ok: false, error: error.message }));
  return true;
});
