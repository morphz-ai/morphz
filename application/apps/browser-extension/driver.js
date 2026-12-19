import { pageAction } from "../desktop/browser-page.cjs";
import { createAccountCookieTracker } from "../desktop/browser-cookie.cjs";
import {
  beginEffect,
  canObserve,
  finishEffect,
} from "../desktop/browser-effect.cjs";
import { extensionWork } from "../../packages/core/src/browser-extension.ts";
import { protect, expectInput, streamLink, deliverFile } from "./page.js";
import { observeDownload, fileInfo } from "./downloads.js";
import { bindViews } from "./tab-view.js";

const db = chrome.storage.session;
const docs = new Map(),
  tabs = new Map(),
  streams = new Map(),
  running = new Map(),
  attached = new Set();
const rejected = (reason) => ({ rejected: true, reason });
const uuid = () => crypto.randomUUID();
export const pattern = (site) =>
  new URL(site).protocol + "//" + new URL(site).hostname + "/*";
export function origin(url) {
  try {
    const u = new URL(url);
    if (["https:", "http:"].includes(u.protocol) && !u.username && !u.password)
      return u.origin;
  } catch {}
  return "";
}
export async function allowed(site) {
  if (!site) return false;
  await accountCookies.settled(new URL(site).hostname);
  return chrome.permissions.contains({
    origins: [pattern(site)],
    permissions: ["cookies"],
  });
}
const ownerOf = ({ owner, task }) =>
  JSON.stringify([owner, task.site, task.purpose, task.account || ""]);
const owned = (p, w) => p && p.owner === ownerOf(w);
const views = bindViews({
  read,
  allowed,
  inject,
  attached,
  keep,
  surrender,
  origin,
});
export const viewTab = views.handle;
export function operatorDisconnected(target) {
  for (const p of docs.values()) {
    if (p.target === target && p.reason === "remote_control")
      void views.pause(p);
  }
}
function keep(p) {
  if (docs.get(p.pageId) !== p) return;
  const { busy, children, ...data } = p;
  return db.set({ ["page:" + p.pageId]: data, ["tab:" + p.tabId]: p.pageId });
}
function newPage(tabId, w, original, parent) {
  const p = {
    tabId,
    pageId: uuid(),
    owner: ownerOf(w),
    target: w.owner.target,
    site: w.task.site,
    epoch: uuid(),
    original,
    parent,
    controller: "agent",
    dirty: false,
    needsCheck: true,
    frames: [],
  };
  docs.set(p.pageId, p);
  tabs.set(tabId, p);
  return p;
}
async function read(id) {
  if (docs.has(id)) return docs.get(id);
  const key = "page:" + id,
    p = (await db.get(key))[key];
  if (!p) return;
  if (docs.has(id)) return docs.get(id);
  docs.set(id, p);
  tabs.set(p.tabId, p);
  p.epoch = uuid();
  p.needsCheck = true;
  p.frames = [];
  p.dispatching = false;
  // A worker restart loses its account watchers and live control. Do not
  // resume an unattended edit before the user has handed this page back.
  if (p.controller === "agent") {
    p.controller = "human";
    p.reason = "driver_restarted";
  }
  await keep(p);
  return p;
}
export async function forTab(tabId) {
  if (tabs.has(tabId)) return tabs.get(tabId);
  const key = "tab:" + tabId;
  const pageId = (await db.get(key))[key];
  return pageId ? read(pageId) : null;
}
async function groupId(owner) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(owner),
  );
  return (
    "group:" +
    Array.from(new Uint8Array(digest), (n) =>
      n.toString(16).padStart(2, "0"),
    ).join("")
  );
}
async function add(p) {
  const group = await groupId(p.owner);
  await navigator.locks.request(group, async () => {
    const prev = (await db.get(group))[group];
    if (prev) {
      const head = await read(prev);
      if (head) {
        p.next = head.pageId;
        head.previous = p.pageId;
        await keep(head);
      }
    }
    await keep(p);
    await db.set({ [group]: p.pageId });
  });
}
async function remove(p) {
  views.forget(p);
  const group = await groupId(p.owner);
  await navigator.locks.request(group, async () => {
    if (docs.get(p.pageId) !== p) return;
    if (p.previous) {
      const before = await read(p.previous);
      if (before) {
        before.next = p.next;
        await keep(before);
      }
    } else if (p.next) await db.set({ [group]: p.next });
    else await db.remove(group);
    if (p.next) {
      const after = await read(p.next);
      if (after) {
        after.previous = p.previous;
        await keep(after);
      }
    }
    docs.delete(p.pageId);
    tabs.delete(p.tabId);
    await db.remove(["page:" + p.pageId, "tab:" + p.tabId]);
  });
}
async function state(p) {
  const tab = await chrome.tabs.get(p.tabId);
  const agent = p.controller === "agent" && origin(tab.url) === p.site;
  return {
    pageId: p.pageId,
    epoch: p.epoch,
    parent: p.parent,
    original: p.original,
    controller: p.controller,
    reason: p.reason,
    loading: tab.status === "loading",
    needsCheck: p.needsCheck,
    pendingVerification: p.pendingVerification,
    dirty: p.dirty,
    popup: p.popup,
    ...(agent
      ? {
          title: tab.title?.slice(0, 300),
          url: tab.url.length <= 4000 ? tab.url : undefined,
        }
      : {}),
  };
}
async function pages(w) {
  const cmd = w.task.command;
  const group = await groupId(ownerOf(w));
  const id = cmd.cursor ?? (await db.get(group))[group];
  let p = id && (await read(id));
  if (id && !owned(p, w)) return rejected("cursor_expired");
  const rows = [];
  let budget = 48000;
  while (p && rows.length < (cmd.limit ?? 8)) {
    const item = await state(p);
    budget -= new TextEncoder().encode(JSON.stringify(item)).length;
    if (budget < 0 && rows.length) break;
    rows.push(item);
    p = p.next && (await read(p.next));
    if (p && !owned(p, w)) return rejected("cursor_expired");
  }
  const key = "offer:" + w.owner.target,
    offer = (await db.get(key))[key];
  return {
    pages: rows,
    nextCursor: p?.pageId ?? null,
    ...(offer?.site === w.task.site && offer.expires > Date.now()
      ? { handoff: offer.id }
      : {}),
  };
}
// Serialize only the short offer/claim transaction. Two workspaces must not
// both claim a single user tab, even when their invitations overlap.
const handoffs = "morphz:tab-handoffs";
async function withdraw(tabId) {
  const reverse = "offered-tab:" + tabId;
  const slot = (await db.get(reverse))[reverse];
  if (!slot) return;
  const current = (await db.get(slot))[slot];
  await db.remove(current?.tabId === tabId ? [slot, reverse] : reverse);
}
export async function offer(tabId, target, site, validate) {
  if (!(await allowed(site))) throw new Error("尚未获得网站访问权限。");
  await navigator.locks.request(handoffs, async () => {
    if (await forTab(tabId)) throw new Error("正在协助此页面。");
    const slot = "offer:" + target;
    const prior = (await db.get(slot))[slot];
    const doc = await chrome.webNavigation.getFrame({ tabId, frameId: 0 });
    if (origin(doc?.url) !== site) throw new Error("页面已变化。");
    validate?.(doc.documentId);
    if (prior && prior.tabId !== tabId) await withdraw(prior.tabId);
    await withdraw(tabId);
    validate?.(doc.documentId);
    await db.set({
      ["offered-tab:" + tabId]: slot,
      [slot]: {
        id: uuid(),
        tabId,
        site,
        documentId: doc.documentId,
        expires: Date.now() + 120000,
      },
    });
  });
}
async function surrender(p, reason, terminal = false) {
  if (!p) return;
  views.forget(p);
  if (
    p.controller === "stopped" ||
    (!terminal &&
      [
        "account_changed",
        "debugger_detached",
        "authorization_revoked",
      ].includes(p.reason))
  )
    return;
  p.controller = terminal ? "stopped" : "human";
  p.reason = reason;
  p.epoch = uuid();
  p.needsCheck = true;
  if (p.busy) running.get(p.busy)?.abort();
  if (attached.delete(p.tabId))
    void chrome.debugger.detach({ tabId: p.tabId }).catch(() => {});
  await keep(p);
  // Both toolbar and remote stop release the claim, not the user's tab.
  if (terminal) await remove(p);
}
export async function human(tabId, action, expectedEpoch) {
  const p = await forTab(tabId);
  if (!p) throw new Error("任务页已关闭。");
  if (action === "take") {
    await surrender(p, "human_input");
    return;
  }
  if (action === "stop") {
    await surrender(p, "human_stop", true);
    return;
  }
  const epoch = p.epoch,
    doc = p.documentId;
  const login = p.reason === "login_required";
  if (
    action !== "give" ||
    (login && expectedEpoch !== epoch) ||
    p.busy ||
    p.controller !== "human" ||
    ["account_changed", "debugger_detached", "authorization_revoked"].includes(
      p.reason,
    ) ||
    !(await allowed(p.site)) ||
    origin((await chrome.tabs.get(tabId)).url) !== p.site
  )
    throw new Error("请核对账号和页面，结束本次协助后重新选择。");
  if (login) {
    const result = await inject(p, doc, pageAction, {
      type: "checkLogin",
      site: p.site,
    });
    if (!result?.ready) throw new Error("请完成登录后再交还。");
  }
  if (
    p.epoch !== epoch ||
    p.documentId !== doc ||
    p.controller !== "human" ||
    p.busy ||
    tabs.get(tabId) !== p ||
    accountCookies.pending(new URL(p.site).hostname)
  )
    throw new Error("页面或账号已变化，请重新核对。");
  views.forget(p);
  p.epoch = uuid();
  p.reason = undefined;
  p.needsCheck = true;
  p.controller = "agent";
  p.handback = true;
  await keep(p);
}
export function disconnect(target) {
  for (const p of docs.values())
    if (
      p.target === target &&
      (p.controller === "agent" || p.reason === "remote_control")
    )
      void surrender(p, "driver_offline");
}
function inject(p, documentId, func, ...args) {
  return chrome.scripting
    .executeScript({
      target: { tabId: p.tabId, documentIds: [documentId] },
      func,
      args,
      world: "ISOLATED",
    })
    .then(([out]) => {
      if (
        !out ||
        out.documentId !== documentId ||
        out.error ||
        out.result == null
      )
        throw new Error("document_changed");
      return out.result;
    });
}
// tabs.update can resolve while tabs.get still describes the previous
// completed document (including about:blank). Subscribe before navigating.
async function navigate(tabId, url, signal) {
  signal.throwIfAborted();
  const nav = chrome.webNavigation;
  const root = (event) =>
    event.tabId === tabId && event.frameId === 0 && event.url !== "about:blank";
  let committed;
  let interactive;
  let finish;
  const done = new Promise((resolve) => {
    finish = resolve;
  });
  const commit = (event) => {
    if (root(event)) committed = event.documentId;
  };
  const complete = (event) => {
    if (root(event) && event.documentId === committed) finish(committed);
  };
  const domReady = (event) => {
    if (root(event) && event.documentId === committed) interactive = committed;
  };
  const fragment = (event) => {
    if (root(event) && event.url === new URL(url).href)
      finish(event.documentId);
  };
  const cancel = () => finish(null);
  const error = (event) => {
    if (root(event)) cancel();
  };
  const removed = (id) => {
    if (id === tabId) cancel();
  };
  const listeners = [
    [nav.onCommitted, commit],
    [nav.onDOMContentLoaded, domReady],
    [nav.onCompleted, complete],
    [nav.onReferenceFragmentUpdated, fragment],
    [nav.onErrorOccurred, error],
    [chrome.tabs.onRemoved, removed],
  ];
  // A slow image needn't prevent inspecting an already interactive document.
  // Never fall back to whatever tab was previously visible.
  const timer = setTimeout(
    () => finish(interactive === committed ? interactive : null),
    8000,
  );
  signal.addEventListener("abort", cancel, { once: true });
  try {
    for (const [event, handler] of listeners) event.addListener(handler);
    await chrome.tabs.update(tabId, { url });
    const documentId = await done;
    signal.throwIfAborted();
    if (!documentId) throw new Error("navigation_unconfirmed");
    const frame = await nav.getFrame({ tabId, frameId: 0 });
    if (frame?.documentId !== documentId || frame.errorOccurred)
      throw new Error("document_changed");
    return frame;
  } finally {
    clearTimeout(timer);
    for (const [event, handler] of listeners) event.removeListener(handler);
    signal.removeEventListener("abort", cancel);
  }
}
async function open(w, signal) {
  const cmd = w.task.command;
  let tab, p, claimedDocument;
  if (cmd.type === "claim") {
    const key = "offer:" + w.owner.target;
    tab = await navigator.locks.request(handoffs, async () => {
      const o = (await db.get(key))[key];
      if (
        o?.id !== cmd.handoff ||
        o.site !== w.task.site ||
        Date.now() > o.expires ||
        (await db.get("offered-tab:" + o.tabId))["offered-tab:" + o.tabId] !==
          key ||
        (await forTab(o.tabId))
      )
        return;
      await db.remove([key, "offered-tab:" + o.tabId]);
      const doc = await chrome.webNavigation.getFrame({
        tabId: o.tabId,
        frameId: 0,
      });
      if (doc?.documentId !== o.documentId || origin(doc.url) !== o.site)
        return;
      const current = await chrome.tabs.get(o.tabId);
      if (signal.aborted || origin(current.url) !== o.site || tabs.has(o.tabId))
        return;
      p = newPage(o.tabId, w, true);
      claimedDocument = p.documentId = o.documentId;
      return current;
    });
    if (!tab) return rejected("handoff_expired");
  } else {
    signal.throwIfAborted();
    tab = await chrome.tabs.create({ active: false, url: "about:blank" });
  }
  p ??= newPage(tab.id, w, false);
  await add(p);
  try {
    let frame;
    if (!p.original) {
      const group = await chrome.tabs.group({ tabIds: [p.tabId] });
      await chrome.tabGroups.update(group, {
        title: "Morphz · " + w.task.purpose.slice(0, 36),
        color: "cyan",
      });
      frame = await navigate(p.tabId, cmd.url, signal);
    } else {
      frame = await chrome.webNavigation.getFrame({
        tabId: p.tabId,
        frameId: 0,
      });
    }
    signal.throwIfAborted();
    if (
      !frame ||
      origin(frame.url) !== p.site ||
      (p.original && frame.documentId !== claimedDocument)
    )
      throw new Error();
    p.documentId = frame.documentId;
    // A new explicit offer can reclaim a document left paused by the old task.
    if (!(await inject(p, p.documentId, protect, p.epoch, p.site, p.original)))
      throw new Error();
    await keep(p);
    return { opened: true, page: await state(p) };
  } catch {
    await surrender(p, "open_unconfirmed");
    return { unknown: true, pageId: p.pageId, reason: p.reason };
  }
}
function assertAgent(p, epoch, signal) {
  signal.throwIfAborted();
  if (
    p.controller !== "agent" ||
    p.epoch !== epoch ||
    docs.get(p.pageId) !== p ||
    accountCookies.pending(new URL(p.site).hostname)
  )
    throw new Error("control_changed");
}
async function precise(p, frame, cmd, point, signal) {
  const tabId = p.tabId,
    target = { tabId },
    epoch = p.epoch;
  const ownedDebugger = !attached.has(tabId);
  if (ownedDebugger) {
    await chrome.debugger.attach(target, "1.3");
    try {
      assertAgent(p, epoch, signal);
    } catch (error) {
      await chrome.debugger.detach(target).catch(() => {});
      throw error;
    }
    attached.add(tabId);
  }
  try {
    assertAgent(p, epoch, signal);
    const send = (method, params) => {
      assertAgent(p, epoch, signal);
      return chrome.debugger.sendCommand(target, method, params);
    };
    const key = cmd.key === "Space" ? " " : cmd.key;
    if (
      !(await inject(
        p,
        frame,
        expectInput,
        epoch,
        cmd.type === "click" ? point : { key },
      ))
    )
      throw new Error();
    if (cmd.type === "click") {
      for (const type of ["mousePressed", "mouseReleased"])
        await send("Input.dispatchMouseEvent", {
          type,
          x: point.x,
          y: point.y,
          button: "left",
          clickCount: 1,
        });
    } else {
      const virtual = {
        Space: 32,
        Tab: 9,
        Enter: 13,
        Escape: 27,
        ArrowUp: 38,
        ArrowDown: 40,
        ArrowLeft: 37,
        ArrowRight: 39,
      };
      const text = cmd.key === "Enter" ? "\r" : cmd.key === "Space" ? " " : undefined;
      for (const type of ["keyDown", "keyUp"])
        await send("Input.dispatchKeyEvent", {
          type,
          key,
          code: cmd.key,
          ...(type === "keyDown" && text ? { text } : {}),
          windowsVirtualKeyCode: virtual[cmd.key],
        });
    }
    return { dispatched: true, native: true };
  } finally {
    if (ownedDebugger && attached.has(tabId)) {
      attached.delete(tabId);
      await chrome.debugger.detach(target).catch(() => {});
    }
  }
}
async function act(w, signal, stream) {
  const {
    site,
    command: c,
    pageId: id,
    epoch,
    frame,
    mode,
    precise: trusted,
  } = w.task;
  if (c.type === "pages") return pages(w);
  if (c.type === "open" || c.type === "claim") return open(w, signal);
  const p = await read(id);
  if (!owned(p, w)) return rejected("page_unavailable");
  if (p.busy) return rejected("page_busy");
  if (p.controller !== "agent" || p.epoch !== epoch)
    return rejected("page_or_control_changed");
  if (!canObserve(p, c)) return rejected("reconcile_first");
  p.busy = w.job;
  const check = () => assertAgent(p, epoch, signal);
  try {
    const f = await chrome.webNavigation.getFrame({
      tabId: p.tabId,
      frameId: 0,
    });
    if (!f || f.documentId !== p.documentId || origin(f.url) !== site)
      return rejected("navigation_pending");
    if (c.type === "frames") {
      if (chrome.webNavigation?.getAllFrames) {
        const all = (await chrome.webNavigation.getAllFrames({ tabId: p.tabId })) ?? [];
        const liveFrames = [];
        for (const item of all) {
          if (item.frameId !== 0 && item.documentId && origin(item.url) === site) {
            if (!liveFrames.includes(item.documentId)) liveFrames.push(item.documentId);
          }
        }
        p.frames = liveFrames.slice(0, 128);
        p.frameOverflow = liveFrames.length > 128;
        void keep(p);
      }
      const start = c.cursor ? p.frames.indexOf(c.cursor) : 0;
      if (start < 0) return rejected("cursor_expired");
      return {
        frames: p.frames.slice(start, start + 16),
        nextCursor: p.frames[start + 16] ?? null,
        complete: !p.frames[start + 16] && !p.frameOverflow,
      };
    }
    const doc = frame ?? p.documentId;
    if (frame && !p.frames.includes(frame))
      return rejected("frame_unavailable");
    if (!(await inject(p, doc, protect, epoch, site, !!p.handback)))
      return rejected("human_input");
    check();
    p.handback = false;
    if (c.type === "close") {
      if (p.original || p.dirty) return rejected("preserve_tab");
      await chrome.tabs.remove(p.tabId);
      return { closed: true, pageId: id };
    }
    if (c.type === "file") return fileInfo(w, c.file);
    if (c.type === "navigate") {
      if (p.dirty || p.original) return rejected("preserve_tab");
      const current = await navigate(p.tabId, c.url, signal);
      if (
        current.documentId !== p.documentId ||
        origin(current.url) !== site ||
        p.controller !== "agent"
      )
        throw new Error("control_changed");
      return { navigated: true, page: await state(p) };
    }
    const op = {
      ...c,
      site,
      control: epoch,
      mode,
      precise: trusted,
      frame,
      filesAllowed: true,
    };
    const perform = async (spec) => {
      check();
      const out = await inject(p, doc, pageAction, spec, uuid());
      if (
        out.reason === "login_required" &&
        p.controller === "agent" &&
        epoch === p.epoch
      )
        await surrender(p, "login_required");
      return out;
    };
    let result;
    if (c.type === "collect") {
      const checked = await perform({ ...op, type: "source" });
      if (!checked.source) return checked;
      check();
      const token = uuid();
      streams.set(token, { stream, tabId: p.tabId, doc, signal });
      try {
        result = await inject(p, doc, streamLink, epoch, site, c.url, token);
      } finally {
        streams.delete(token);
      }
    } else if (c.type === "upload") {
      if (!stream?.input) return rejected("no_read_access");
      const token = uuid();
      const ready = await perform({
        ...op,
        type: "prepareUpload",
        filename: stream.input.name,
        operation: token,
      });
      if (!ready.ready) return ready;
      let offset = 0;
      while (offset < stream.input.bytes) {
        check();
        const part = await stream.pull(offset);
        check();
        if (
          part.sent <= offset ||
          part.sent > stream.input.bytes ||
          !(await inject(p, doc, deliverFile, epoch, token, part.part))
        )
          throw new Error();
        offset = part.sent;
      }
      check();
      if (!(await inject(p, doc, deliverFile, epoch, token, null)))
        throw new Error();
      result = { dispatched: true, file: c.file };
    } else if (c.type === "download") {
      const link = await perform({ ...op, type: "inspect" });
      if (link.reason === "login_required") return link;
      if (!link.source) return rejected("direct_download_link_required");
      result = await observeDownload(w, link.source, signal, () =>
        perform({ ...op, type: "click" }),
      );
    } else {
      if (["click", "fill", "drag", "key"].includes(c.type))
        p.dispatching = true;
      beginEffect(p, w.task, w.job);
      if (p.pendingVerification && (mode === "submit" || mode === "publish")) {
        await keep(p);
        check();
      }
      result = await perform(op);
      if (trusted && !result.rejected)
        result = await precise(p, doc, c, result, signal);
    }
    if (result?.reason === "login_required") return result;
    if (p.controller !== "agent" || signal.aborted)
      return { unknown: true, reason: "control_changed" };
    if (epoch === p.epoch && p.controller === "agent")
      finishEffect(p, w.task, result);
    if (result?.rejected) return result;
    if (c.type === "snapshot" && !c.cursor && epoch === p.epoch) {
      p.needsCheck = false;
      if (
        !frame &&
        !result.unknown &&
        result.snapshotId &&
        (stream?.native || stream?.standalone)
      )
        views.remember(p, w);
    }
    if (["fill", "key", "upload", "drag"].includes(c.type)) p.dirty = true;
    if (result?.unknown) p.needsCheck = true;
    return { ...result, page: await state(p) };
  } catch (error) {
    const msg = error instanceof Error ? error.message : "";
    if (
      msg &&
      (msg.includes("快照已过期") ||
        msg.includes("不能由 Agent 填写") ||
        msg.includes("不能接受此值") ||
        msg.includes("不是输入框") ||
        msg.includes("不能更换筛选条件") ||
        msg.includes("需要文件输入框"))
    ) {
      return rejected(msg);
    }
    p.needsCheck = true;
    return { unknown: true, reason: "observe_before_continuing", pageId: id };
  } finally {
    p.busy = undefined;
    p.dispatching = false;
    if (docs.has(id)) await keep(p);
  }
}

export async function dispatch(value, profile, stream, controller) {
  const w = extensionWork.parse(value);
  if (w.task.profile && w.task.profile !== profile)
    return rejected("profile_changed");
  if (!(await allowed(w.task.site))) return rejected("grant_required");
  if (running.has(w.job)) return rejected("job_busy");
  // The Runtime owns durable receipts and does not reissue an accepted job.
  // Also fence recent duplicate deliveries locally including across MV3 wakes.
  const key = "recent-executions";
  const receipt = await groupId(JSON.stringify([w.owner.target, w.job]));
  if (running.has(w.job)) return rejected("job_busy");
  running.set(w.job, controller);
  try {
    const fresh = await navigator.locks.request(key, async () => {
      const recent = (await db.get(key))[key] ?? [];
      if (recent.includes(receipt)) return false;
      await db.set({ [key]: [receipt, ...recent.slice(0, 511)] });
      return true;
    });
    if (!fresh) return { unknown: true, reason: "already_received_check_page" };
    controller.signal.throwIfAborted();
    return await act(w, controller.signal, stream);
  } finally {
    running.delete(w.job);
  }
}
chrome.runtime.onConnect.addListener((port) => {
  if (!port.name.startsWith("collect-")) return;
  const item = streams.get(port.name.slice(8));
  if (
    !item ||
    port.sender.id !== chrome.runtime.id ||
    port.sender.tab?.id !== item.tabId ||
    port.sender.documentId !== item.doc ||
    item.signal.aborted
  )
    return port.disconnect();
  const cancel = () => port.disconnect();
  item.signal.addEventListener("abort", cancel, { once: true });
  port.onDisconnect.addListener(() =>
    item.signal.removeEventListener("abort", cancel),
  );
  port.onMessage.addListener(
    (data) =>
      void item.stream
        .write(data)
        .then((out) => port.postMessage(out))
        .catch(cancel),
  );
});
chrome.tabs.onRemoved.addListener((id) => {
  void navigator.locks.request(handoffs, () => withdraw(id));
  void forTab(id).then((p) => p && remove(p));
});
chrome.runtime.onMessage.addListener((msg, sender) => {
  if (msg.type !== "take" || !sender.tab || sender.id !== chrome.runtime.id)
    return;
  void forTab(sender.tab.id).then((p) => {
    if (
      p &&
      (p.controller === "agent" ||
        p.reason === "remote_control" ||
        p.reason === "viewer_disconnected") &&
      msg.epoch === p.epoch
    ) {
      p.dirty = true;
      return surrender(p, "human_input");
    }
  });
});
export async function detached({ tabId }) {
  if (tabId && attached.delete(tabId))
    await surrender(await forTab(tabId), "debugger_detached");
}
chrome.debugger.onDetach.addListener(detached);
export async function permissionRemoved() {
  await Promise.all(
    [...docs.values()].map(async (p) => {
      if (!(await allowed(p.site))) await surrender(p, "authorization_revoked");
    }),
  );
}
chrome.permissions.onRemoved.addListener(permissionRemoved);
const accountCookies = createAccountCookieTracker((domain) => {
  for (const p of docs.values()) {
    const host = new URL(p.site).hostname;
    if ((host === domain || host.endsWith("." + domain)) && p.documentId)
      void surrender(
        p,
        p.controller === "human" && p.reason === "login_required"
          ? "login_required"
          : "account_changed",
      );
  }
});
function watchAccounts() {
  const events = chrome.cookies?.onChanged;
  if (events && !events.hasListener(accountCookies.observe))
    events.addListener(accountCookies.observe);
}
watchAccounts();
chrome.permissions.onAdded.addListener(watchAccounts);
function navigated(evt) {
  const p = tabs.get(evt.tabId);
  if (!p || evt.url === "about:blank") return;
  if (evt.frameId !== 0) {
    if (origin(evt.url) === p.site && !p.frames.includes(evt.documentId)) {
      if (p.frames.length < 128) p.frames.push(evt.documentId);
      else p.frameOverflow = true;
      void keep(p);
    }
    return;
  }
  views.forget(p);
  if (p.reason === "remote_control" || p.reason === "viewer_disconnected")
    void surrender(p, "navigation");
  p.epoch = uuid();
  p.documentId = evt.documentId;
  p.needsCheck = true;
  p.dirty = false;
  p.frames = [];
  p.frameOverflow = false;
  if (origin(evt.url) !== p.site) void surrender(p, "outside_site");
  else void keep(p);
}
chrome.webNavigation.onCommitted.addListener(navigated);
chrome.webNavigation.onHistoryStateUpdated.addListener(navigated);
chrome.webNavigation.onReferenceFragmentUpdated.addListener(navigated);
chrome.webNavigation.onCreatedNavigationTarget.addListener((evt) => {
  const p = tabs.get(evt.sourceTabId);
  if (!p?.dispatching || p.controller !== "agent" || origin(evt.url) !== p.site)
    return;
  const [owner, site, purpose, account] = JSON.parse(p.owner);
  const child = newPage(
    evt.tabId,
    { owner, task: { site, purpose, account } },
    false,
    p.pageId,
  );
  p.popup = child.pageId;
  void add(child)
    .then(async () => {
      const info = await chrome.tabs.get(p.tabId);
      if (info.groupId >= 0)
        await chrome.tabs.group({
          groupId: info.groupId,
          tabIds: [child.tabId],
        });
    })
    .catch(() => surrender(child, "popup_failed"));
});
