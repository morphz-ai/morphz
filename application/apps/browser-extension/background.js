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
import {
  active,
  detach,
  forget,
  isCenter,
  linkedTarget,
  listenToWorkspaces,
  pair,
  toolbarWorkspace,
} from "./workspace-link.js";
import { nativeLink } from "./native.js";
import {
  enqueueAccess,
  pendingAccess,
  dismissAccess,
} from "./access-requests.js";
const local = chrome.storage.local;
// Selection belongs to one live connection. A new port or a new online
// period on the same port must never inherit a previous popup's gesture.
let native;
function changed() {
  void chrome.runtime
    .sendMessage({ type: "destinations-changed" })
    .catch(() => {});
}
const profile = navigator.locks.request("morphz:profile", async () => {
  const { id } = await local.get("id");
  if (id) return id;
  const key = crypto.randomUUID();
  await local.set({ id: key });
  return key;
});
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
        identity.ready?.();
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
listenToWorkspaces(serve);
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
    if (!(await linkedTarget(route, target))) stale();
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
    const { candidate, target, ticket, connector, count } =
      await toolbarWorkspace(tab, center, msg.type);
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
          ) {
            const isMac = /mac/i.test(
              globalThis.navigator?.userAgentData?.platform ||
                globalThis.navigator?.platform ||
                "",
            );
            choices.push({
              id: native.id,
              target: macStatus.target,
              label: isMac ? "这台 Mac 上的任务" : "这台电脑上的任务",
            });
          }
        }
        const route =
          ticket && active.get(target || ticket.value.binding.node_id);
        return {
          mac: macStatus,
          profile: await profile,
          canPair: !!candidate,
          pairing: candidate && {
            target,
            name: candidate.name,
            profile: candidate.value.binding.profile_id,
          },
          center,
          connected: center ? !!route?.id : connected,
          connector: ticket && connector,
          count,
          name: route?.name || ticket?.name,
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
        return pair(tab, msg.selection);
      case "disconnect":
        if (ticket && connector === msg.connector)
          return detach(connector, msg.count);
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
