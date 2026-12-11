// This origin is unique to the preview. The application owns the file reader.
const fragment = new URLSearchParams(location.hash.slice(1));
const parentOrigin = fragment.get("parent");
const channel = fragment.get("channel");
const virtualRoot = "/content/";
const workerUrl = new URL("/worker.js", location.href).href;

function acceptApplication(event) {
  if (
    event.source !== parent ||
    event.origin !== parentOrigin ||
    event.data?.type !== "morphz-preview-open" ||
    event.data.channel !== channel ||
    typeof event.data.entry !== "string" ||
    !event.ports[0]
  )
    return;
  removeEventListener("message", acceptApplication);
  void openPreview(event.ports[0], event.data.entry);
}

function activated(registration) {
  const worker =
    registration.installing ?? registration.waiting ?? registration.active;
  if (!worker) throw new Error("Preview worker unavailable");
  return new Promise((resolve, reject) => {
    const ready = () => {
      if (worker.state === "activated" || worker.state === "redundant") {
        worker.removeEventListener("statechange", ready);
        if (worker.state === "activated") resolve();
        else reject(new Error("Preview worker activation failed"));
      }
    };
    worker.addEventListener("statechange", ready);
    ready();
  });
}

async function openPreview(port, entry) {
  const pending = new Map();
  let seenEntry = false;
  port.onmessage = ({ data }) => {
    const request = pending.get(data?.id);
    if (!request) return;
    request.reply(data.file instanceof Blob ? data.file : null);
  };
  navigator.serviceWorker?.addEventListener("message", (event) => {
    if (
      event.source?.scriptURL !== workerUrl ||
      event.data?.type !== "preview-file" ||
      typeof event.data.path !== "string" ||
      !event.ports[0]
    )
      return;
    const responsePort = event.ports[0];
    if (pending.size >= 24) {
      responsePort.postMessage(null);
      responsePort.close();
      return;
    }
    const id = crypto.randomUUID();
    const reply = (file) => {
      if (!pending.delete(id)) return;
      clearTimeout(timer);
      responsePort.postMessage(file);
      responsePort.close();
      if (file && event.data.path === entry) seenEntry = true;
    };
    const timer = setTimeout(() => reply(null), 3_500);
    pending.set(id, { reply });
    port.postMessage({ type: "read", id, path: event.data.path });
  });

  try {
    const registration = await navigator.serviceWorker.register(workerUrl, {
      scope: "/",
    });
    window.addEventListener("pagehide", () => void registration.unregister(), {
      once: true,
    });
    await activated(registration);
    const frame = document.createElement("iframe");
    frame.title = "文件预览";
    frame.setAttribute("sandbox", "allow-scripts allow-same-origin");
    frame.referrerPolicy = "no-referrer";
    frame.addEventListener(
      "load",
      () => {
        if (seenEntry) port.postMessage({ type: "rendered" });
      },
      { once: true },
    );
    frame.src = virtualRoot + entry;
    document.body.append(frame);
  } catch {
    port.postMessage({ type: "unavailable" });
  }
}

if (
  parent !== window &&
  /^[a-f0-9-]{36}$/.test(channel ?? "") &&
  parentOrigin
) {
  // The server's frame-ancestors policy also narrows who can embed the shell.
  try {
    if (new URL(parentOrigin).origin === parentOrigin) {
      addEventListener("message", acceptApplication);
      parent.postMessage(
        { type: "morphz-preview-ready", channel },
        parentOrigin,
      );
    }
  } catch {}
}
