export const manuscriptLimit = 512 * 1024;
const measure = new TextEncoder();

const resultOf = (request) =>
  new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

function settled(transaction) {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () =>
      reject(transaction.error ?? new Error("文稿事务未保存"));
  });
}

function validText(text) {
  if (typeof text !== "string" || measure.encode(text).length > manuscriptLimit)
    throw new Error("这篇文稿超过 512 KB。请先导出，或分成几篇保存。");
}

export async function openManuscripts(name = "morphz-writer") {
  const request = indexedDB.open(name, 1);
  request.onupgradeneeded = () => {
    const db = request.result;
    const directory = db.createObjectStore("directory", { keyPath: "id" });
    directory.createIndex("updated", ["updatedAt", "id"], { unique: true });
    db.createObjectStore("text", { keyPath: "id" });
    const drafts = db.createObjectStore("drafts", {
      keyPath: ["id", "editor"],
    });
    drafts.createIndex("recent", ["id", "time", "editor"]);
    db.createObjectStore("preferences");
  };
  const db = await resultOf(request);
  db.onversionchange = () => db.close();
  return {
    close: () => db.close(),
    async list(after, count = 20) {
      if (!Number.isInteger(count) || count < 1 || count > 50)
        throw new Error("无效的文稿目录页");
      const index = db
        .transaction("directory")
        .objectStore("directory")
        .index("updated");
      const cursor = index.openCursor(
        after ? IDBKeyRange.upperBound(after, true) : undefined,
        "prev",
      );
      return new Promise((resolve, reject) => {
        const entries = [];
        cursor.onerror = () => reject(cursor.error);
        cursor.onsuccess = () => {
          const row = cursor.result;
          if (!row || entries.length === count) {
            const last = entries.at(-1);
            resolve({
              entries,
              next: row && last ? [last.updatedAt, last.id] : null,
            });
            return;
          }
          entries.push(row.value);
          row.continue();
        };
      });
    },
    async read(id) {
      const tx = db.transaction(["directory", "text"]);
      const [meta, body] = await Promise.all([
        resultOf(tx.objectStore("directory").get(id)),
        resultOf(tx.objectStore("text").get(id)),
      ]);
      if (!meta && !body) return null;
      if (!meta || !body || meta.revision !== body.revision)
        throw new Error("文稿记录不完整，请保留当前草稿");
      return { ...meta, text: body.text };
    },
    async save(draft) {
      validText(draft.text);
      if (typeof draft.title !== "string" || draft.title.length > 120)
        throw new Error("标题最多 120 字符");
      const title = draft.title.trim() || "未命名文稿";
      const tx = db.transaction(["directory", "text", "drafts"], "readwrite");
      const finished = settled(tx);
      const directory = tx.objectStore("directory");
      const textStore = tx.objectStore("text");
      const saved = await resultOf(directory.get(draft.id));
      if (saved?.command === draft.command) {
        const body = await resultOf(textStore.get(draft.id));
        await finished;
        if (saved.title !== title || body?.text !== draft.text)
          throw new Error("保存身份与原内容不一致");
        return { status: "saved", record: saved };
      }
      if ((saved?.revision ?? 0) !== draft.revision) {
        tx.objectStore("drafts").put({ ...draft, time: Date.now() });
        await finished;
        return { status: "conflict", revision: saved?.revision ?? 0 };
      }
      const now = Date.now();
      const record = {
        id: draft.id,
        title,
        // Keep the directory key immutable across saves, including records
        // already indexed under the original field name.
        updatedAt: saved?.updatedAt ?? now,
        modifiedAt: now,
        revision: draft.revision + 1,
        command: draft.command,
      };
      directory.put(record);
      textStore.put({
        id: record.id,
        revision: record.revision,
        text: draft.text,
      });
      tx.objectStore("drafts").delete([draft.id, draft.editor]);
      await finished;
      return { status: "saved", record };
    },
    async recovery(id) {
      const index = db
        .transaction("drafts")
        .objectStore("drafts")
        .index("recent");
      const range = IDBKeyRange.bound(
        [id, 0, ""],
        [id, Number.MAX_SAFE_INTEGER, "\uffff"],
      );
      const first = await resultOf(index.openCursor(range, "prev"));
      return first?.value ?? null;
    },
    async removeRecovery(draft) {
      const tx = db.transaction("drafts", "readwrite");
      const finished = settled(tx);
      const store = tx.objectStore("drafts");
      const key = [draft.id, draft.editor];
      const existing = await resultOf(store.get(key));
      if (existing?.command === draft.command) store.delete(key);
      await finished;
    },
    async preference(key, value) {
      if (arguments.length === 1)
        return resultOf(
          db.transaction("preferences").objectStore("preferences").get(key),
        );
      const tx = db.transaction("preferences", "readwrite");
      const completed = settled(tx);
      tx.objectStore("preferences").put(value, key);
      await completed;
    },
  };
}
