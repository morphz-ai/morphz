const virtualRoot = "/content/";
const virtualOrigin = self.location.origin + virtualRoot;
const mime = {
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  json: "application/json; charset=utf-8",
  txt: "text/plain; charset=utf-8",
  csv: "text/csv; charset=utf-8",
  wasm: "application/wasm",
  webp: "image/webp",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  avif: "image/avif",
  svg: "image/svg+xml",
  woff2: "font/woff2",
  woff: "font/woff",
  mp4: "video/mp4",
  webm: "video/webm",
  mp3: "audio/mpeg",
  ogg: "audio/ogg",
};
const policy = [
  "sandbox allow-scripts allow-same-origin",
  "default-src 'none'",
  `script-src ${virtualOrigin} 'unsafe-inline' 'wasm-unsafe-eval'`,
  `style-src ${virtualOrigin} 'unsafe-inline'`,
  `img-src ${virtualOrigin} data: blob:`,
  `font-src ${virtualOrigin} data:`,
  `media-src ${virtualOrigin} blob:`,
  `connect-src ${virtualOrigin}`,
  "frame-src 'none'",
  "worker-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");
const safeHeaders = {
  "Content-Security-Policy": policy,
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
  "Permissions-Policy":
    "camera=(), microphone=(), geolocation=(), display-capture=(), clipboard-read=(), clipboard-write=()",
};

self.addEventListener("install", (event) =>
  event.waitUntil(self.skipWaiting()),
);
self.addEventListener("activate", (event) =>
  event.waitUntil(self.clients.claim()),
);

function fromShell(shell, path) {
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    const finish = (value) => {
      clearTimeout(timer);
      port1.close();
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), 4_000);
    port1.onmessage = ({ data }) => finish(data instanceof Blob ? data : null);
    shell.postMessage({ type: "preview-file", path }, [port2]);
  });
}

async function read(request, path) {
  // Discover the shell on demand so the browser can suspend the worker between reads.
  const windows = await self.clients.matchAll({
    type: "window",
    includeUncontrolled: true,
  });
  const shell = windows.find((client) => new URL(client.url).pathname === "/");
  if (!shell) return new Response(null, { status: 404, headers: safeHeaders });
  const blob = await fromShell(shell, path);
  if (!blob) return new Response(null, { status: 404, headers: safeHeaders });
  const extension = /\.([A-Za-z0-9]+)$/.exec(path)?.[1].toLowerCase();
  const headers = new Headers({
    ...safeHeaders,
    "Content-Type": Object.hasOwn(mime, extension)
      ? mime[extension]
      : "application/octet-stream",
    "Content-Length": String(blob.size),
    "Accept-Ranges": "bytes",
  });
  const range = request.headers.get("Range");
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    const start = match?.[1]
      ? Number(match[1])
      : Math.max(0, blob.size - Number(match?.[2]));
    const end =
      match?.[1] && match[2]
        ? Math.min(Number(match[2]), blob.size - 1)
        : blob.size - 1;
    if (
      !match ||
      (!match[1] && !match[2]) ||
      !Number.isSafeInteger(start) ||
      start > end
    ) {
      headers.set("Content-Range", `bytes */${blob.size}`);
      headers.delete("Content-Length");
      return new Response(null, { status: 416, headers });
    }
    headers.set("Content-Range", `bytes ${start}-${end}/${blob.size}`);
    headers.set("Content-Length", String(end - start + 1));
    return new Response(
      request.method === "HEAD" ? null : blob.slice(start, end + 1),
      {
        status: 206,
        headers,
      },
    );
  }
  return new Response(request.method === "HEAD" ? null : blob, { headers });
}

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  // After activation this disposable origin serves only local files. A viewer
  // navigation outside the virtual tree must not fall through to an HTTP host.
  const path = url.pathname.startsWith(virtualRoot)
    ? url.pathname.slice(virtualRoot.length)
    : "";
  if (
    !path ||
    path.length > 4096 ||
    !["GET", "HEAD"].includes(event.request.method)
  ) {
    event.respondWith(
      new Response(null, { status: 404, headers: safeHeaders }),
    );
    return;
  }
  event.respondWith(
    read(event.request, path).catch(
      () => new Response(null, { status: 503, headers: safeHeaders }),
    ),
  );
});
