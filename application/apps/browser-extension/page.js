// Each function is copied into the extension's isolated world by Chromium.
// No injected source string, page-supplied selector or page message is used.
export function protect(epoch, site, handback) {
  if (location.origin !== site) return false;
  const previous = globalThis.__morphzControl;
  if (previous?.paused && !handback) return false;
  if (previous?.epoch === epoch) return !previous.paused;
  previous?.abort.abort();
  globalThis.__morphzBrowserSnapshot?.observer?.disconnect();
  delete globalThis.__morphzBrowserSnapshot;
  const state = (globalThis.__morphzControl = {
    epoch,
    abort: new AbortController(),
    paused: false,
  });
  const take = (event) => {
    if (!event.isTrusted || state.paused) return;
    const expected = state.expected;
    if (
      expected &&
      performance.now() < expected.until &&
      ((event.type === "pointerdown" &&
        Math.abs(expected.x - event.clientX) < 1 &&
        Math.abs(expected.y - event.clientY) < 1) ||
        (event.type === "wheel" && expected.wheel) ||
        (event.type === "keydown" && expected.key === event.key))
    ) {
      state.expected = null;
      return;
    }
    state.paused = true;
    delete globalThis.__morphzBrowserSnapshot;
    void chrome.runtime.sendMessage({ type: "take", epoch }).catch(() => {});
  };
  for (const type of ["pointerdown", "wheel", "keydown", "touchstart"])
    addEventListener(type, take, {
      capture: true,
      passive: true,
      signal: state.abort.signal,
    });
  return true;
}
export function expectInput(epoch, description) {
  const state = globalThis.__morphzControl;
  if (!state || state.epoch !== epoch || state.paused) return false;
  state.expected = { ...description, until: performance.now() + 1000 };
  return true;
}

// Fetch only a previously observed, authorized direct link. Stream with
// acknowledgement backpressure, never infer read authority from a download.
export async function streamLink(epoch, site, address, operation) {
  const guard = globalThis.__morphzControl;
  const valid = () =>
    guard &&
    !guard.paused &&
    guard.epoch === epoch &&
    location.origin === site &&
    guard === globalThis.__morphzControl;
  if (!valid() || new URL(address).origin !== site)
    throw new Error("stale_link");
  const close = new AbortController();
  const reply = chrome.runtime.connect({ name: "collect-" + operation });
  let next;
  reply.onDisconnect.addListener(() => {
    close.abort();
    next?.reject(new Error("stopped"));
  });
  reply.onMessage.addListener((value) => next?.resolve(value));
  try {
    const response = await fetch(address, {
      credentials: "same-origin",
      cache: "no-store",
      redirect: "error",
      signal: close.signal,
    });
    if (!response.ok || !response.body) throw new Error("resource_unavailable");
    const reader = response.body.getReader();
    let offset = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      for (let i = 0; i < value.length; i += 48 * 1024) {
        if (!valid()) throw new Error("control_changed");
        const data = value.subarray(i, i + 48 * 1024);
        const chunk = btoa(String.fromCharCode(...data));
        next = Promise.withResolvers();
        reply.postMessage({ chunk, offset });
        offset += data.length;
        if ((await next.promise).offset !== offset)
          throw new Error("unexpected_offset");
      }
    }
    return { collected: offset };
  } finally {
    close.abort();
    reply.disconnect();
  }
}

function guessMimeType(name) {
  const ext = String(name || "").split(".").pop()?.toLowerCase();
  const table = {
    csv: "text/csv",
    txt: "text/plain",
    json: "application/json",
    pdf: "application/pdf",
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    webp: "image/webp",
    gif: "image/gif",
    svg: "image/svg+xml",
    xml: "application/xml",
    html: "text/html",
    md: "text/markdown",
    zip: "application/zip",
    doc: "application/msword",
    docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    xls: "application/vnd.ms-excel",
    xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  };
  return table[ext] || "";
}

export function deliverFile(epoch, op, chunk) {
  const guard = globalThis.__morphzControl;
  if (!guard || guard.paused || guard.epoch !== epoch) return false;
  const entry = guard.file;
  if (!entry || entry.id !== op || !entry.el.isConnected) return false;
  if (chunk !== null) {
    entry.parts.push(Uint8Array.from(atob(chunk), (c) => c.charCodeAt(0)));
    return true;
  }
  delete guard.file;
  if (
    entry.el.disabled ||
    entry.el.type !== "file" ||
    entry.el.form?.action !== entry.action
  )
    return false;
  const data = new DataTransfer();
  const mime = guessMimeType(entry.name);
  data.items.add(
    new File(entry.parts, entry.name, mime ? { type: mime } : undefined),
  );
  entry.el.files = data.files;
  entry.el.dispatchEvent(new Event("input", { bubbles: true }));
  entry.el.dispatchEvent(new Event("change", { bubbles: true }));
  return true;
}
