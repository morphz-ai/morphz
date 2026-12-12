const { randomUUID } = require("node:crypto");
const { mkdirSync, mkdtempSync, lstatSync, realpathSync } = require("node:fs");
const { join, basename } = require("node:path");
const { app } = require("electron");
const revision = (path) => {
  const s = lstatSync(path, { bigint: true });
  if (!s.isFile() || s.isSymbolicLink() || realpathSync(path) !== path)
    throw new Error("文件已替换。");
  return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(":");
};
// Only the main process owns paths. No model-selected path is sent to CDP.
class TaskFiles {
  constructor() {
    this.records = new Map();
    this.owners = new Map();
  }
  accept(page, item) {
    const pending = page.export;
    if (
      !pending ||
      pending.item ||
      !page.authorized() ||
      page.epoch !== pending.epoch
    )
      return false;
    try {
      const url = new URL(item.getURL());
      if (
        url.origin !== page.site ||
        item.getURLChain().some((part) => new URL(part).origin !== page.site)
      )
        return false;
      const base = join(app.getPath("userData"), "task-downloads");
      mkdirSync(base, { mode: 0o700, recursive: true });
      if (lstatSync(base).isSymbolicLink()) return false;
      const directory = mkdtempSync(join(realpathSync(base), "export-"));
      const filename = basename(item.getFilename()).replace(
        /[\x00-\x1f:\u202a-\u202e]/g,
        "_",
      );
      if (
        !filename ||
        filename === "." ||
        filename === ".." ||
        Buffer.byteLength(filename) > 245
      )
        return false;
      const path = join(directory, filename);
      item.setSavePath(path);
      pending.item = item;
      item.once("done", async (_event, state) => {
        // Chromium can finish between the two halves of a cookie renewal.
        // Keep this one receipt until the identity is known. The DownloadItem
        // itself is no longer usable after this event.
        pending.finished = true;
        while (page.export === pending && page.account.pending(page.hostname))
          await page.account.settled(page.hostname);
        if (page.export !== pending) return;
        if (!page.authorized() || !this.records.has(pending.info.file))
          return this.revoke(page);
        page.export = undefined;
        const info = pending.info;
        info.state = state;
        if (state === "completed") {
          try {
            const version = revision(path);
            Object.assign(info, {
              name: filename,
              bytes: lstatSync(path).size,
              version,
            });
            this.records.set(info.file, {
              info,
              path,
              owner: page.owner,
              site: page.site,
            });
          } catch {
            info.state = "changed";
          }
        }
        pending.resolve({ ...info });
      });
      return true;
    } catch {
      return false;
    }
  }
  async start(page, invoke) {
    if (page.export) return { rejected: true, reason: "export_in_progress" };
    const owned = this.owners.get(page.owner) ?? new Set();
    if (owned.size >= 512)
      return { rejected: true, reason: "task_file_capacity" };
    this.owners.set(page.owner, owned);
    const info = { file: randomUUID(), state: "pending" };
    owned.add(info.file);
    this.records.set(info.file, { info, owner: page.owner, site: page.site });
    const { promise, resolve } = Promise.withResolvers();
    const pending = (page.export = { epoch: page.epoch, info, resolve });
    let timer;
    try {
      const result = await invoke();
      if (result?.rejected) return result;
      return await Promise.race([
        promise,
        new Promise((done) => {
          timer = setTimeout(
            () =>
              done(
                pending.item
                  ? { ...info }
                  : { unknown: true, reason: "download_unconfirmed" },
              ),
            6000,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
      if (!pending.item) {
        this.records.delete(info.file);
        owned.delete(info.file);
        if (page.export === pending) page.export = undefined;
      }
    }
  }
  get(page, id) {
    const entry = this.records.get(id);
    if (!entry || entry.owner !== page.owner || entry.site !== page.site)
      throw new Error("无此任务文件。");
    if (entry.path && revision(entry.path) !== entry.info.version)
      throw new Error("文件已变化。");
    return entry;
  }
  async upload(page, file, code) {
    const entry = this.get(page, file);
    if (!entry.path) return { rejected: true, reason: "file_not_ready" };
    const debug = page.web.debugger,
      epoch = page.epoch;
    // CDP returns a node by reference. Keep login refusals primitive so
    // they are not mistaken for a stale file element or retained as handles.
    const result = await page.evaluate(
      "((value) => value instanceof HTMLInputElement ? value : value?.reason)(" +
        code +
        ")",
      false,
    );
    if (result.value === "login_required")
      return { rejected: true, reason: "login_required" };
    if (
      result.subtype !== "node" ||
      !result.objectId ||
      !debug.isAttached() ||
      page.epoch !== epoch ||
      !page.authorized() ||
      this.get(page, file) !== entry
    )
      return { rejected: true, reason: "stale_file_input" };
    try {
      await debug.sendCommand("DOM.setFileInputFiles", {
        objectId: result.objectId,
        files: [entry.path],
      });
      return { file, version: entry.info.version, dispatched: true };
    } finally {
      await debug
        .sendCommand("Runtime.releaseObject", { objectId: result.objectId })
        .catch(() => {});
    }
  }
  revoke(page) {
    if (page.export) {
      const pending = page.export;
      page.export = undefined;
      this.records.delete(pending.info.file);
      this.owners.get(page.owner)?.delete(pending.info.file);
      if (!pending.finished) pending.item?.cancel();
      pending.resolve({ unknown: true, reason: "control_changed" });
    }
  }
  release(owner) {
    const keys = this.owners.get(owner);
    if (!keys) return;
    for (const key of keys) this.records.delete(key);
    this.owners.delete(owner);
  }
}
module.exports = { TaskFiles };
