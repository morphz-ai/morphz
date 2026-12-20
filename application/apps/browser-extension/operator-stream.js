// Runs only in Chromium's isolated world on the workspace connector. There
// is deliberately no DOM, window messaging or externally connectable API.
const address = location.href;
const ticket = new URLSearchParams(location.hash.slice(1));
const nonce = /^[a-f0-9]{32}$/;
const recent = new Set();
const active = new Map();

async function readEvents(stream, emit) {
  // Axum emits one JSON data line per event and comment keep-alives.
  const reader = stream
    .pipeThrough(new TextDecoderStream("utf-8", { fatal: true }))
    .getReader();
  let line = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      const parts = (line + value).split("\n");
      line = parts.pop();
      if (line.length > 131072) throw Error();
      for (const part of parts) {
        if (part.length > 131072) throw Error();
        if (part.startsWith("data:")) emit(JSON.parse(part.slice(5)));
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function connect(port) {
  const target = port.name.split(":")[1];
  if (
    !/^browser-edge-[0-9a-f]{64}$/.test(target) ||
    port.name !== "tab-operator-" + ticket.get("key") + ":" + target ||
    port.sender?.id !== chrome.runtime.id ||
    port.sender.tab ||
    location.href !== address
  )
    return port.disconnect();
  active.get(target)?.close();
  let controller, auth, retry, socket;
  let delay = 500;
  const pending = new Set();
  function close() {
    if (active.get(target)?.port !== port) return;
    active.delete(target);
    clearTimeout(retry);
    controller?.abort();
    pending.clear();
    auth = undefined;
    port.disconnect();
  }
  active.set(target, { port, close });
  port.onDisconnect.addListener(close);

  function request(body) {
    if (location.href !== address || !auth) throw Error();
    return fetch(
      location.origin +
        "/api/platform/browser-edge/nodes/" +
        auth.nodeId +
        "/computer",
      {
        method: body ? "POST" : "GET",
        body,
        headers: {
          "x-morphz-token": auth.csrfToken,
          "x-morphz-browser-edge-token": auth.token,
          ...(body
            ? { "content-type": "application/json" }
            : { accept: "text/event-stream" }),
        },
        mode: "same-origin",
        credentials: "same-origin",
        cache: "no-store",
        redirect: "error",
        signal: body
          ? AbortSignal.any([controller.signal, AbortSignal.timeout(5500)])
          : controller.signal,
      },
    );
  }
  function localStream(signal) {
    const url = new URL(
      "/api/platform/browser-edge/nodes/" + auth.nodeId + "/computer",
      location.origin,
    );
    url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
    const ws = (socket = new WebSocket(url));
    ws.binaryType = "arraybuffer";
    signal.addEventListener("abort", () => ws.close(), { once: true });
    return new ReadableStream({
      start(source) {
        ws.onopen = () => {
          if (signal.aborted || !auth || location.href !== address)
            return ws.close();
          ws.send(
            JSON.stringify({ token: auth.token, csrfToken: auth.csrfToken }),
          );
        };
        ws.onmessage = ({ data }) => {
          if (signal.aborted || !(data instanceof ArrayBuffer))
            return ws.close();
          source.enqueue(new Uint8Array(data));
        };
        ws.onclose = () => {
          if (!signal.aborted) source.close();
        };
      },
      cancel() {
        ws.close();
      },
    });
  }
  async function listen() {
    if (active.get(target)?.port !== port) return;
    const stream = (controller = new AbortController());
    try {
      let events;
      if (auth.duplex) {
        events = localStream(stream.signal);
      } else {
        const response = await request();
        if ([401, 403, 404].includes(response.status)) return close();
        if (
          !response.ok ||
          !response.headers.get("content-type")?.startsWith("text/event-stream")
        )
          throw Error();
        events = response.body;
      }
      await readEvents(events, (packet) => {
        delay = 500;
        const id = packet?.id;
        if (
          stream.signal.aborted ||
          typeof id !== "string" ||
          !nonce.test(id) ||
          recent.has(id)
        )
          return;
        if (pending.size >= 128 || location.href !== address) throw Error();
        // Runtime relay expires each one-shot call after six seconds. Keep
        // accepted IDs past this deadline even across a credential rotation.
        recent.add(id);
        pending.add(id);
        setTimeout(() => {
          recent.delete(id);
          pending.delete(id);
        }, 12000);
        port.postMessage(packet);
      });
    } catch {
      // Reconnect the stream, never an input or its response.
    } finally {
      stream.abort();
      socket = undefined;
      pending.clear();
      if (active.get(target)?.port === port) {
        port.postMessage({ lost: true });
        retry = setTimeout(() => void listen(), delay);
        delay = Math.min(delay * 2, 30000);
      }
    }
  }
  port.onMessage.addListener((msg) => {
    if (active.get(target)?.port !== port) return;
    if (!auth) {
      if (msg?.nodeId !== target || !/^mzv1-[a-f0-9]{64}$/.test(msg?.token))
        return close();
      auth = msg;
      void listen();
      return;
    }
    if (!pending.delete(msg?.id)) return;
    const current = controller;
    if (auth.duplex) {
      if (
        socket?.readyState !== WebSocket.OPEN ||
        location.href !== address ||
        socket.bufferedAmount > 4 * 1024 * 1024
      )
        return socket?.close();
      socket.send(JSON.stringify(msg));
      return;
    }
    // A lost reply expires only its own one-shot command. Retire the shared
    // channel on credential loss, not on a transient error in a single tab.
    void request(JSON.stringify(msg))
      .then((response) => {
        if ([401, 403, 404].includes(response.status)) current.abort();
        return response.body?.cancel();
      })
      .catch(() => {});
  });
}

if (
  window === window.top &&
  (location.pathname === "/browser-connector.html" ||
    location.pathname === "/app/browser-connector.html") &&
  ticket.get("id") === chrome.runtime.id &&
  ticket.has("key")
) {
  chrome.runtime.onConnect.addListener(connect);
  addEventListener("pagehide", () => {
    for (const route of active.values()) route.close();
  });
}
