// Shared resource security policy, independent of HTTP or Electron.
import { STARTUP_THEME_SYNC_CSP_HASH } from "./startup-theme-sync.js";

export const browserPreviewDomain = "morphzusercontent.com";
export const browserPreviewFrameSources = `frame-src 'self' https://*.${browserPreviewDomain}`;

export const appContentSecurityPolicy =
  `default-src 'self'; script-src 'self' 'wasm-unsafe-eval' '${STARTUP_THEME_SYNC_CSP_HASH}'; worker-src 'self'; font-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; media-src 'self' blob:; connect-src 'self'; ${browserPreviewFrameSources}; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`;
// Only the trusted program worker performs network I/O for the guest, after
// the claimed job's Runtime permission and effect receipt have been checked.
export function appStaticContentSecurityPolicy(pathname: string) {
  return /^\/assets\/program-runtime\.worker-[A-Za-z0-9_-]+\.js$/u.test(pathname)
    ? appContentSecurityPolicy.replace("connect-src 'self'", "connect-src * data: blob:")
    : appContentSecurityPolicy;
}

export const applicationViewPolicy =
  "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; worker-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";
export const applicationViewPermissions =
  "camera=(), microphone=(), geolocation=(), display-capture=(), clipboard-read=(), clipboard-write=()";

export const htmlPreviewDocumentPath = "/html-preview-frame.html";
export const maxHtmlPreviewLength = 256 * 1024;
// The fixed preview document (not the application shell) can run inline
// scripts. Its opaque origin and its own response policy survive writing the
// preview document. No connected resources or privileged features are needed.
export const htmlPreviewContentPolicy =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src data:; connect-src 'none'; worker-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";
export const htmlPreviewDocumentHeaders = {
  "Content-Security-Policy": `sandbox allow-scripts; ${htmlPreviewContentPolicy}; frame-ancestors 'self'`,
  "Permissions-Policy": applicationViewPermissions,
};
// Embed only the document receiver, not user-authored markup. Using the
// location fragment keeps the channel out of requests/logs. The opaque child
// accepts one bounded message from its actual same-installation parent.
export const htmlPreviewDocument = `<!doctype html>
<html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${htmlPreviewContentPolicy}">
<title>HTML 预览</title>
</head><body><script>
  const channel = location.hash.slice(1);
  const parentOrigin = location.protocol === "morphz:" ? "morphz://app" : location.origin;
  if (parent !== window && /^[0-9a-f-]{36}$/.test(channel)) {
    const receive = (event) => {
      if (event.source !== parent || event.origin !== parentOrigin ||
          event.data?.channel !== channel || event.data?.type !== "morphz-html-preview" ||
          typeof event.data.html !== "string" || event.data.html.length > ${maxHtmlPreviewLength}) return;
      removeEventListener("message", receive);
      document.open();
      document.write(event.data.html);
      document.close();
    };
    addEventListener("message", receive);
    parent.postMessage({ type: "morphz-html-preview-ready", channel }, parentOrigin);
  }
</script></body></html>`;

const inlineAttachmentMimes = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "image/avif",
  "application/pdf",
  "text/plain",
  "text/markdown",
]);

// Uploaded bytes are not application code, even when served on the app
// origin. Share this boundary with the custom Desktop resource protocol.
export function messageAttachmentHeaders(mime: string): Record<string, string> {
  return {
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "sandbox; default-src 'none'",
    ...(inlineAttachmentMimes.has(mime)
      ? {}
      : { "Content-Disposition": "attachment" }),
  };
}

export const resourceMime: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".wasm": "application/wasm",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webp": "image/webp",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
};
