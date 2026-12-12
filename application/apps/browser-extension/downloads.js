const db = chrome.storage.session;
const ids = new Map();
const owner = (w) => JSON.stringify(w.owner);
const denied = (reason) => ({ rejected: true, reason });
export async function observeDownload(w, url, signal, start) {
  if (!(await chrome.permissions.contains({ permissions: ["downloads"] })))
    return denied("download_grant_required");
  if (ids.has(url)) return denied("download_in_progress");
  const { promise, resolve } = Promise.withResolvers();
  const file = crypto.randomUUID();
  const key = "download:" + file;
  const finish = (c) => resolve(c);
  const created = (item) => {
    if (
      item.url !== url ||
      !item.referrer ||
      new URL(item.referrer).origin !== w.task.site
    )
      return;
    finish(item.id);
  };
  const stopped = () => finish(null);
  const timer = setTimeout(stopped, 8000);
  ids.set(url, file);
  signal.addEventListener("abort", stopped, { once: true });
  chrome.downloads.onCreated.addListener(created);
  try {
    const result = await start();
    if (result.rejected) return result;
    const id = await promise;
    if (id === null) return { unknown: true, reason: "download_unconfirmed" };
    await db.set({ [key]: { id, owner: owner(w), url } });
    return fileInfo(w, file);
  } finally {
    ids.delete(url);
    clearTimeout(timer);
    chrome.downloads.onCreated.removeListener(created);
    signal.removeEventListener("abort", stopped);
  }
}
export async function fileInfo(w, file) {
  const key = "download:" + file;
  const row = (await db.get(key))[key];
  if (
    !row ||
    row.owner !== owner(w) ||
    !(await chrome.permissions.contains({ permissions: ["downloads"] }))
  )
    return denied("no_read_access");
  const [item] = await chrome.downloads.search({ id: row.id, limit: 1 });
  if (!item || item.url !== row.url) return denied("file_changed");
  return {
    file,
    state: item.state,
    bytes: item.bytesReceived,
    readable: false,
    reason: "select_file_to_read",
  };
}
