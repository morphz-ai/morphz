// The popup shows one request at a time. Keep an ordered queue in session
// storage across MV3 worker restarts. Reads touch only the head or one site.
const db = chrome.storage.session;
const queue = "access-requests";
const read = async (key) => (await db.get(key))[key];
const badge = (count) =>
  chrome.action.setBadgeText({ text: count ? String(count) : "" });

export function enqueueAccess(site, download) {
  return navigator.locks.request(queue, async () => {
    // Chrome origin permissions apply to all ports of a host. Downloads are
    // one separate browser-wide permission, requested only on a granted site.
    const url = new URL(site);
    const key = download
      ? "access:downloads"
      : "access:" + url.protocol + "//" + url.hostname;
    if (await read(key)) return;
    const { head, tail, count = 0 } = (await read(queue)) ?? {};
    const patch = {
      [key]: { id: crypto.randomUUID(), site, download },
      [queue]: { head: head ?? key, tail: key, count: count + 1 },
    };
    if (tail) patch[tail] = { ...(await read(tail)), next: key };
    await db.set(patch);
    await badge(count + 1);
  });
}

export function pendingAccess() {
  return navigator.locks.request(queue, async () => {
    const state = await read(queue);
    if (!state?.head) return;
    const { id, site, download } = await read(state.head);
    return { id, site, download, count: state.count };
  });
}

export function dismissAccess(id) {
  return navigator.locks.request(queue, async () => {
    const state = await read(queue);
    if (!state?.head) return;
    const current = await read(state.head);
    // Dismissing a stale popup must never consume the next permission.
    if (!id || current.id !== id) return;
    const count = state.count - 1;
    await db.set({
      [state.head]: null,
      [queue]: count ? { head: current.next, tail: state.tail, count } : null,
    });
    await db.remove(state.head);
    await badge(count);
  });
}
