import { extensionBinding } from "../../packages/core/src/browser-extension.ts";
import { operatorChannel } from "./operator.js";
import { origin } from "./driver.js";

const db = chrome.storage.session,
  local = chrome.storage.local;
const access = (key) => db.get(key).then((x) => x[key]);
export const active = new Map();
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
const extraCenters =
  typeof __MORPHZ_EXTRA_CENTERS__ !== "undefined"
    ? __MORPHZ_EXTRA_CENTERS__
    : [];
export const isCenter = (url) => {
  try {
    const u = new URL(url);
    return (
      ["https://morphz.ai", "https://app.morphz.ai", ...extraCenters].includes(
        u.origin,
      ) ||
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
function connectorPrefix(url) {
  try {
    const path = new URL(url).pathname;
    return path === "/app" || path.startsWith("/app/") ? "/app" : "";
  } catch {
    return "";
  }
}
function connectorAddress({ base, prefix = "", key }) {
  return (
    base +
    prefix +
    "/browser-connector.html#id=" +
    chrome.runtime.id +
    "&key=" +
    key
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
// One explicitly paired browser profile owns a pinned page in the original
// storage origin. Different conversations keep separate signed bindings,
// workers and task ports. Only a verified binding can survive browser exit.
const resumeKey = "morphz:resume-workspace";
const managers = new Map();
const pending = new Map();
const targetOf = (entry) => entry.value.binding.node_id;
const entries = (ticket) => [ticket, ...(ticket.others || [])];
const pairedKey = ({ base, value: { scope, binding } }) =>
  binding.profile_id &&
  "linked:" +
    JSON.stringify([
      base,
      ...JSON.parse(scope).slice(0, 2),
      binding.profile_id,
    ]);
function matches(entry, value) {
  return (
    entry?.value.scope === value.scope &&
    entry.value.binding.node_id === value.binding.node_id &&
    entry.value.binding.profile_id === value.binding.profile_id
  );
}
const exclusive = (fn) => navigator.locks.request("morphz:pair", fn);

async function remember(tabId, entry, port) {
  if (active.get(targetOf(entry))?.port !== port) return;
  const ticket = await access("connector:" + tabId);
  if (!ticket || ticket.closing || !pairedKey(ticket)) return;
  const { key, base, prefix = "" } = ticket;
  const { value, name } = entry;
  const others = entries(ticket)
    .filter((item) => targetOf(item) !== targetOf(entry))
    .map(({ value, name }) => ({ value, name }));
  await db.set({
    ["connector:" + tabId]: {
      key,
      base,
      prefix,
      value,
      name,
      others,
      confirmed: true,
    },
    ["node:" + targetOf(entry)]: tabId,
    [nameKey(name)]: tabId,
  });
  // Remember the last active workspace only. Reopening other sessions is
  // demand-driven. No cookies, node bearer, key material or commands here.
  await local.set({ [resumeKey]: { key, base, prefix, value, name } });
  const request = pending.get(tabId);
  if (request) {
    pending.delete(tabId);
    await join(tabId, { ...ticket, confirmed: true }, request);
  }
}
async function resumeTicket() {
  const saved = (await local.get(resumeKey))[resumeKey];
  if (
    !saved ||
    !isCenter(saved.base) ||
    origin(saved.base) !== saved.base ||
    !/^[0-9a-f-]{36}$/.test(saved.key) ||
    !nameOf(saved.name)
  )
    return;
  const prefix = saved.prefix ?? "";
  if (prefix !== "" && prefix !== "/app") return;
  const parsed = extensionBinding.safeParse(saved.value);
  if (!parsed.success || !parsed.data.binding.profile_id) return;
  return {
    key: saved.key,
    base: saved.base,
    prefix,
    name: nameOf(saved.name),
    value: parsed.data,
    confirmed: true,
  };
}
async function unremember(ticket) {
  if (pairedKey(ticket) && (await resumeTicket())?.key === ticket.key)
    await local.remove(resumeKey);
}
async function register(tabId, ticket) {
  const group = pairedKey(ticket);
  await db.set({
    ["connector:" + tabId]: ticket,
    ["node:" + targetOf(ticket)]: tabId,
    [nameKey(ticket.name)]: tabId,
    ...(group && { [group]: tabId }),
  });
}

async function openConnector(ticket) {
  const page = await chrome.tabs.create({
    url: "about:blank",
    active: false,
    pinned: true,
  });
  if (page.incognito) {
    await chrome.tabs.remove(page.id);
    throw Error("无法在隐身窗口连接工作区。");
  }
  await register(page.id, ticket);
  try {
    await chrome.tabs.update(page.id, { url: connectorAddress(ticket) });
  } catch (err) {
    await forgetLocked(page.id, false, true);
    throw err;
  }
}
// Chrome may restore its pinned tabs before or after onStartup. A restored
// tab must prove the exact prior nonce and origin before being adopted.
async function adopt(tab, sender) {
  const saved = await resumeTicket();
  if (
    !saved ||
    !tab.pinned ||
    sender.url !== connectorAddress(saved) ||
    (await access(pairedKey(saved))) ||
    !(await isConnector(tab.id, saved))
  )
    return;
  await register(tab.id, saved);
  return saved;
}
async function restore() {
  const saved = await resumeTicket();
  if (!saved || (await access(pairedKey(saved)))) return;
  const window = await chrome.windows.getLastFocused({
    windowTypes: ["normal"],
  });
  if (!window || window.incognito) return;
  await openConnector(saved);
}
let starting = Promise.resolve();
function startup() {
  // A single grace period lets already-restored tabs claim their own ticket.
  starting = new Promise((resolve) => setTimeout(resolve, 1200))
    .then(() => exclusive(restore))
    .catch(() => {});
}
chrome.runtime.onStartup.addListener(startup);
// Edge can report an unpacked extension as installed again after restart.
// A fresh installation has no verified ticket and opens nothing.
chrome.runtime.onInstalled.addListener(startup);
async function attach(tabId, ticket, entry) {
  if (
    !ticket.confirmed ||
    ticket.closing ||
    !(await isConnector(tabId, ticket))
  )
    return false;
  const manager = managers.get(tabId);
  if (!manager) return false;
  const target = targetOf(entry);
  if (manager.members.has(target))
    return matches(manager.members.get(target), entry.value);
  // Limit in-flight registration requests, never evict a running job.
  if (manager.members.size >= 16) throw Error("工作区连接繁忙，请稍后重试。");
  if (
    entries(ticket).some((other) => nameKey(other.name) === nameKey(entry.name))
  )
    throw Error("已有同名工作区，请换个便于辨认的名称。");
  manager.members.set(target, entry);
  manager.port.postMessage(entry.value);
  return true;
}

export const pair = (tab, selection) =>
  exclusive(() => pairLocked(tab, selection));
async function pairLocked(tab, selection) {
  const { value } = (await workspace(tab)) ?? {};
  if (
    !value ||
    value.binding.node_id !== selection?.target ||
    value.binding.profile_id !== selection.profile
  )
    throw new Error("当前对话已变化，请重新打开扩展。");
  const name = nameOf(selection.name);
  if (!name) throw new Error("请输入工作区名称。");
  const base = origin(tab.url);
  const prefix = connectorPrefix(tab.url);
  const next = { key: crypto.randomUUID(), base, prefix, value, name };
  const provider = value.binding.node_id;
  const previous = await access("node:" + provider);
  if (previous) {
    const ticket = await access("connector:" + previous);
    if (
      ticket?.base === base &&
      (ticket.prefix || "") === prefix &&
      entries(ticket).some((item) => matches(item, value)) &&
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
  const shared = pairedKey(next) && (await access(pairedKey(next)));
  if (shared) {
    const ticket = await access("connector:" + shared);
    if (ticket && pairedKey(ticket) === pairedKey(next)) {
      if (await attach(shared, ticket, { value, name })) return;
      throw Error("请先检查已固定的浏览器工作区。");
    }
  }
  await openConnector(next);
}

async function dropIndex(tabId, entry) {
  const node = targetOf(entry);
  if (entry.name && (await access(nameKey(entry.name))) === tabId)
    await db.remove(nameKey(entry.name));
  if ((await access("node:" + node)) === tabId) await db.remove("node:" + node);
  const owner = active.get(node);
  if (owner?.tabId === tabId) owner.close();
}
// Revoke automatic resume first, then let already-claimed jobs return their
// receipts. A plain tab close has no such grace period and revokes at once.
export async function detach(tabId, count) {
  let complete;
  await exclusive(async () => {
    const key = "connector:" + tabId;
    const ticket = await access(key);
    if (!ticket) return;
    const manager = managers.get(tabId);
    if (count != null && count !== entries(ticket).length)
      throw Error("连接已变化，请重新确认要断开的工作区。");
    if (!manager || !ticket.confirmed) return forgetLocked(tabId, true);
    if (!manager.draining) {
      await unremember(ticket);
      await db.set({ [key]: { ...ticket, closing: true } });
      manager.draining = new Promise((resolve) => {
        manager.finish = resolve;
      });
      manager.port.postMessage({ retireAll: true });
    }
    complete = manager.draining;
  });
  await complete;
}
export function forget(tabId, close, keep = false) {
  return exclusive(() => forgetLocked(tabId, close, keep));
}
async function forgetLocked(tabId, close, keep = false) {
  const key = "connector:" + tabId;
  const known = await access(key);
  if (!known) return;
  if (!keep) await unremember(known);
  const group = pairedKey(known);
  if (group && (await access(group)) === tabId) await db.remove(group);
  await db.remove(key);
  pending.delete(tabId);
  const manager = managers.get(tabId);
  manager?.close();
  for (const entry of entries(known)) await dropIndex(tabId, entry);
  if (close && (await isConnector(tabId, known)))
    await chrome.tabs.remove(tabId);
}
chrome.tabs.onRemoved.addListener((id, info) => {
  managers.get(id)?.close();
  void access("connector:" + id).then((ticket) => {
    if (ticket) return forget(id, false, info.isWindowClosing);
  });
});
chrome.webNavigation.onBeforeNavigate.addListener(({ tabId, frameId, url }) => {
  const manager = managers.get(tabId);
  if (manager && frameId === 0 && manager.port.sender.url !== url)
    void forget(tabId, false);
});
chrome.tabs.onUpdated.addListener((id, change) => {
  if (change.pinned === false) void forget(id, false);
});

async function join(id, ticket, { value, hint }) {
  const name = nameOf(hint) || "浏览器工作区";
  const names = new Set(
    [...(managers.get(id)?.members.values() ?? [])].map((e) => nameKey(e.name)),
  );
  let label = name;
  for (let i = 2; names.has(nameKey(label)); i++)
    label = name.slice(0, 54) + " (" + i + ")";
  await attach(id, ticket, { value, name: label });
}

// A web page can only resume a profile the user explicitly enabled. It
// cannot register a new grant, read other grants, or supply credentials.
chrome.runtime.onMessageExternal.addListener((msg, sender, reply) => {
  if (
    msg?.type !== "workspace-state" ||
    !sender.tab ||
    sender.tab.incognito ||
    sender.frameId !== 0 ||
    !sender.documentId ||
    !isCenter(sender.url) ||
    sender.origin !== origin(sender.url)
  )
    return;
  const no = { paired: false, connected: false };
  const parsed = extensionBinding.safeParse({
    scope: msg.scope,
    binding: msg.binding,
  });
  if (!parsed.success || !parsed.data.binding.profile_id) {
    reply(no);
    return;
  }
  const value = parsed.data;
  const base = sender.origin;
  const group = pairedKey({ base, value });
  void starting
    .then(() =>
      exclusive(async () => {
        const id = await access(group);
        if (!id) return no;
        const ticket = await access("connector:" + id);
        if (!ticket || ticket.closing || pairedKey(ticket) !== group) return no;
        const target = value.binding.node_id;
        const match = entries(ticket).find((e) => targetOf(e) === target);
        if (match && !matches(match, value)) return no;
        const doc = await chrome.webNavigation.getFrame({
          tabId: sender.tab.id,
          frameId: 0,
        });
        if (doc?.documentId !== sender.documentId) return no;
        if (!match) {
          const request = { value, hint: msg.name };
          if (!ticket.confirmed || !managers.has(id)) {
            pending.set(id, request);
            return { paired: !!ticket.confirmed, connected: false };
          }
          await join(id, ticket, request);
        }
        const current = active.get(target);
        const connected = !!current?.id && current.tabId === id;
        if (connected && match && targetOf(ticket) !== target) {
          const manager = managers.get(id);
          if (manager) {
            manager.port.postMessage({ prioritize: target });
            await remember(id, match, current.port);
          }
        }
        return { paired: !!ticket.confirmed, connected };
      }),
    )
    .then(reply, () => reply(no));
  return true;
});

function manage(port, ticket) {
  const tabId = port.sender.tab.id;
  if (managers.has(tabId)) throw Error();
  const members = new Map(
    entries(ticket).map((entry) => [targetOf(entry), entry]),
  );
  const manager = {
    members,
    port,
    close() {
      if (managers.get(tabId) !== manager) return;
      managers.delete(tabId);
      manager.finish?.();
      for (const node of members.keys()) {
        const route = active.get(node);
        if (route?.tabId === tabId) route.close();
      }
      port.disconnect();
    },
  };
  managers.set(tabId, manager);
  port.onDisconnect.addListener(manager.close);
  port.onMessage.addListener((msg) => {
    if (managers.get(tabId) !== manager) return;
    if (msg?.requestDisconnect) return void detach(tabId);
    if (msg?.leave && manager.draining) return void forget(tabId, true);
    if (msg?.revoked) return void forget(tabId, false);
    if (manager.draining) return;
    const node = msg?.retired;
    const entry = members.get(node);
    if (!entry) return;
    void exclusive(async () => {
      if (
        manager.draining ||
        managers.get(tabId) !== manager ||
        members.get(node) !== entry
      )
        return;
      members.delete(node);
      const key = "connector:" + tabId;
      const live = await access(key);
      if (
        live?.key !== ticket.key ||
        !entries(live).some((item) => targetOf(item) === node)
      )
        return;
      await dropIndex(tabId, entry);
      const remaining = entries(live).filter((item) => targetOf(item) !== node);
      if (!remaining.length) return forgetLocked(tabId, false);
      const [{ name, value }, ...others] = remaining;
      await db.set({ [key]: { ...live, name, value, others } });
      const saved = await resumeTicket();
      if (saved?.key === ticket.key && targetOf(saved) === node)
        await local.set({
          [resumeKey]: {
            base: ticket.base,
            prefix: ticket.prefix || "",
            key: ticket.key,
            name,
            value,
          },
        });
    });
  });
  for (const entry of members.values()) port.postMessage(entry.value);
}

export function listenToWorkspaces(serve) {
  chrome.runtime.onConnectExternal.addListener((port) => {
    const sender = port.sender,
      tab = sender?.tab;
    if (
      !tab ||
      sender.frameId !== 0 ||
      !isCenter(sender.url) ||
      tab.incognito ||
      !tab.pinned
    )
      return port.disconnect();

    let disconnected = false;
    port.onDisconnect.addListener(() => {
      disconnected = true;
    });
    void exclusive(async () => {
      const key = "connector:" + tab.id;
      const ticket = (await access(key)) ?? (await adopt(tab, sender));
      if (
        disconnected ||
        !ticket ||
        ticket.closing ||
        sender.origin !== ticket.base ||
        sender.url !== connectorAddress(ticket) ||
        !sender.documentId
      )
        throw new Error();
      const name = "workspace-" + ticket.key;
      const profile = pairedKey(ticket);
      if (profile && port.name === name) return manage(port, ticket);
      let entry = ticket;
      if (profile) {
        const manager = managers.get(tab.id);
        if (
          !manager ||
          manager.port.sender.documentId !== sender.documentId ||
          !port.name.startsWith(name + ":")
        )
          throw Error();
        entry = manager.members.get(port.name.slice(name.length + 1));
        if (!entry) throw Error();
      } else if (
        port.name !== name ||
        (await access("node:" + targetOf(ticket))) !== tab.id
      )
        throw Error();
      const target = targetOf(entry);
      if (ticket.closing || disconnected || active.has(target))
        throw new Error();
      const close = serve(
        port,
        target,
        {
          active: () => active.get(target)?.port === port,
          ready: profile
            ? () => void exclusive(() => remember(tab.id, entry, port))
            : undefined,
          operator: operatorChannel(target, sender, ticket.key),
        },
        ticket.base,
      );
      active.set(target, { port, close, tabId: tab.id, name: entry.name });
      try {
        port.postMessage(entry.value);
      } catch {
        close();
      }
    }).catch(() => port.disconnect());
  });
}

export async function linkedTarget(route, target) {
  const ticket = await access("connector:" + route.tabId);
  return (
    !!ticket &&
    entries(ticket).some((entry) => targetOf(entry) === target) &&
    (await isConnector(route.tabId, ticket)) &&
    (await chrome.tabs.get(route.tabId)).pinned
  );
}

export async function toolbarWorkspace(tab, center, action) {
  const candidate =
    center && ["status", "disconnect"].includes(action)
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

  if (
    ticket &&
    candidate &&
    (ticket.base !== origin(tab.url) ||
      !entries(ticket).some((e) => matches(e, candidate.value)))
  )
    return { candidate, target };
  return {
    candidate,
    target,
    ticket,
    connector,
    count: ticket ? entries(ticket).length : 0,
  };
}
