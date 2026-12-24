(function () {
  "use strict";

  let channel = null;
  let facade = null;
  const pending = new Map();
  let resolveReady = null;
  let rejectReady = null;

  const connected = new Promise((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });

  function nextUuid() {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
    return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, function (c) {
      const r = (Math.random() * 16) | 0;
      return (c === "x" ? r : (r & 0x3) | 0x8).toString(16);
    });
  }

  function applyTheme(theme) {
    if (!theme) return;
    const isDark =
      theme.resolvedScheme === "dark" ||
      theme.appearance === "dark" ||
      (theme.appearance === "system" &&
        typeof matchMedia === "function" &&
        matchMedia("(prefers-color-scheme: dark)").matches);
    document.documentElement.setAttribute("data-color-scheme", isDark ? "dark" : "light");
  }

  function setStatus(text) {
    const el = document.getElementById("readerStatus");
    if (el) el.textContent = text;
  }

  async function hostCall(method, payload) {
    await connected;
    const requestId = nextUuid();
    return new Promise((resolve, reject) => {
      pending.set(requestId, { resolve, reject });
      facade.send(
        JSON.stringify({
          type: "morphz-cognitive-ui/v1:request",
          channel,
          requestId,
          request: Object.assign({ method }, payload),
        }),
      );
    });
  }

  async function loadShelf() {
    const shelf = document.getElementById("bookshelf");
    if (!shelf) return;
    try {
      const res = await hostCall("invoke", {
        operationId: "books.list",
        parameters: { limit: 20 },
        resources: [],
        commandId: null,
      });
      const books = (res && res.result && res.result.books) || [];
      shelf.textContent = "";
      if (!books.length) {
        const p = document.createElement("p");
        p.className = "reader-empty";
        p.textContent = "书架暂无书籍。";
        shelf.appendChild(p);
        setStatus("就绪");
        return;
      }
      for (const book of books) {
        const card = document.createElement("article");
        card.className = "reader-card";
        const title = document.createElement("div");
        title.className = "reader-card-title";
        title.textContent = book.title;
        const meta = document.createElement("div");
        meta.className = "reader-card-meta";
        meta.textContent = `${String(book.format || "").toUpperCase()} · ${book.sectionCount} 节`;
        card.appendChild(title);
        card.appendChild(meta);
        shelf.appendChild(card);
      }
      setStatus(`${books.length} 本书`);
    } catch {
      setStatus("加载失败");
    }
  }

  function init() {
    if (typeof window.__morphzCognitiveDocument !== "function") {
      setStatus("请在 Morphz 中打开阅读应用");
      rejectReady(new Error("unsupported"));
      return;
    }
    facade = window.__morphzCognitiveDocument();
    facade.subscribe(
      function (raw) {
        let msg;
        try {
          msg = JSON.parse(raw);
        } catch {
          return;
        }
        if (msg.type === "morphz-cognitive-ui/v1:init") {
          channel = msg.channel;
          applyTheme(msg.context && msg.context.theme);
          resolveReady(msg.context);
          void loadShelf();
          return;
        }
        if (msg.type === "morphz-cognitive-ui/v1:response") {
          const item = pending.get(msg.requestId);
          if (!item) return;
          pending.delete(msg.requestId);
          if (msg.ok) item.resolve(msg.result);
          else item.reject(new Error((msg.error && msg.error.code) || "error"));
        }
      },
      function () {
        setStatus("连接已断开");
      },
    );
    facade.send(JSON.stringify({ type: "morphz-cognitive-ui/v1:connect" }));
  }

  const refreshBtn = document.getElementById("btnRefresh");
  if (refreshBtn) {
    refreshBtn.addEventListener("click", function () {
      void loadShelf();
    });
  }

  init();
})();
