const { randomBytes } = require("node:crypto");
const {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
} = require("node:fs");
const { dirname, extname, isAbsolute, join, resolve } = require("node:path");

const PREVIEW_SCHEME = "morphz-local-preview";
const MAX_TOKENS = 24;
const MAX_PREVIEW_ASSET_BYTES = 16 * 1024 * 1024;
const TOKEN_TTL_MS = 12 * 60 * 60 * 1000;

const BLOCKED_SEGMENTS = new Set([
  ".git",
  ".hg",
  ".svn",
  "node_modules",
  ".ssh",
  ".aws",
  ".gnupg",
  ".codex",
  ".config",
  ".docker",
  ".kube",
]);

const SENSITIVE_NAME_PATTERN =
  /^(?:\.env(?:\.|$)|\.morphz-write-|\.npmrc$|\.pypirc$|\.netrc$|\.pgpass$|\.bash_history$|\.zsh_history$|\.credentials$|credentials\.json$|id_(?:rsa|dsa|ecdsa|ed25519)$)|\.(?:pem|key|p12|pfx|sqlite|sqlite3|db|wal|shm)$/i;

const MIME_BY_EXT = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".xhtml": "application/xhtml+xml; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".cjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".wasm": "application/wasm",
  ".xml": "application/xml; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json; charset=utf-8",
};

function isSensitive(filePath) {
  return filePath
    .split(/[\\/]/)
    .filter(Boolean)
    .some(
      (part) =>
        BLOCKED_SEGMENTS.has(part.toLowerCase()) ||
        SENSITIVE_NAME_PATTERN.test(part),
    );
}

function normalizeForContainment(rawPath, platform = process.platform) {
  if (platform === "win32") {
    let p = rawPath.replace(/\\/g, "/").replace(/\/+/g, "/").toLowerCase();
    if (p.length > 3 && p.endsWith("/")) p = p.slice(0, -1);
    return p;
  }
  let p = rawPath.replace(/\/+/g, "/");
  if (p.length > 1 && p.endsWith("/")) p = p.slice(0, -1);
  return platform === "darwin" ? p.toLowerCase() : p;
}

function isWithinDirectory(rootDir, targetPath, platform = process.platform) {
  const normRoot = normalizeForContainment(rootDir, platform);
  const normTarget = normalizeForContainment(targetPath, platform);
  if (normTarget === normRoot) return true;
  const prefix = normRoot.endsWith("/") ? normRoot : `${normRoot}/`;
  return normTarget.startsWith(prefix);
}

function buildSelectionBridgeScript(token, parentOrigin) {
  const safeToken = JSON.stringify(token);
  const safeParentOrigin = JSON.stringify(parentOrigin || "*");
  return `<script data-morphz-preview-bridge="1">
(function(){
  if (window.__morphzLocalHtmlBridge) return;
  window.__morphzLocalHtmlBridge = true;
  var TOKEN = ${safeToken};
  var TARGET = ${safeParentOrigin};
  var timer = null;
  function send(payload) {
    try {
      window.parent.postMessage(Object.assign({ type: "morphz-local-html-selection", token: TOKEN }, payload), TARGET);
    } catch (_) {}
  }
  function emitSelection() {
    var sel = window.getSelection && window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount !== 1) {
      send({ cleared: true });
      return;
    }
    var range = sel.getRangeAt(0);
    var text = (sel.toString() || "").trim();
    if (!text) {
      send({ cleared: true });
      return;
    }
    var rect = range.getBoundingClientRect();
    var allText = (document.body && document.body.textContent) || "";
    var start = allText.indexOf(text);
    var end = start >= 0 ? start + text.length : text.length;
    var prefix = start >= 0 ? allText.slice(Math.max(0, start - 60), start) : "";
    var suffix = start >= 0 ? allText.slice(end, end + 60) : "";
    send({
      cleared: false,
      text: text.slice(0, 30000),
      start: Math.max(0, start),
      end: Math.max(0, end),
      prefix: prefix,
      suffix: suffix,
      rect: {
        left: rect.left,
        top: rect.top,
        right: rect.right,
        bottom: rect.bottom,
        width: rect.width,
        height: rect.height
      }
    });
  }
  document.addEventListener("mouseup", function () {
    clearTimeout(timer);
    timer = setTimeout(emitSelection, 16);
  }, true);
  document.addEventListener("keyup", function () {
    clearTimeout(timer);
    timer = setTimeout(emitSelection, 16);
  }, true);
  window.addEventListener("message", function (ev) {
    if (ev.source !== window.parent) return;
    if (TARGET !== "*" && ev.origin !== TARGET) return;
    if (!ev.data || ev.data.type !== "morphz-local-html-locate" || ev.data.token !== TOKEN) return;
    var query = String(ev.data.text || "").trim();
    if (!query || !window.find) return;
    try {
      var sel = window.getSelection();
      if (sel) sel.removeAllRanges();
      window.find(query, false, false, true, false, false, false);
    } catch (_) {}
  });
})();
</script>`;
}

function injectBridge(htmlBuffer, token, parentOrigin) {
  const html = htmlBuffer.toString("utf8");
  const script = buildSelectionBridgeScript(token, parentOrigin);
  const lower = html.toLowerCase();
  const bodyIdx = lower.lastIndexOf("</body>");
  if (bodyIdx >= 0) {
    return Buffer.from(
      html.slice(0, bodyIdx) + script + html.slice(bodyIdx),
      "utf8",
    );
  }
  const htmlIdx = lower.lastIndexOf("</html>");
  if (htmlIdx >= 0) {
    return Buffer.from(
      html.slice(0, htmlIdx) + script + html.slice(htmlIdx),
      "utf8",
    );
  }
  return Buffer.from(`${html}\n${script}`, "utf8");
}

function readAssetBounded(filePath, maxBytes) {
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
  const fd = openSync(filePath, flags);
  try {
    const info = fstatSync(fd, { bigint: true });
    if (!info.isFile()) return null;
    if (info.size > BigInt(maxBytes)) return { tooLarge: true };
    const size = Number(info.size);
    const buf = Buffer.alloc(size);
    let total = 0;
    while (total < size) {
      const read = readSync(fd, buf, total, size - total, total);
      if (read <= 0) break;
      total += read;
    }
    return { body: total === buf.length ? buf : buf.subarray(0, total) };
  } finally {
    closeSync(fd);
  }
}

function createLocalHtmlPreviewBroker({
  parentOrigin = "morphz://app",
  now = Date.now,
  platform = process.platform,
} = {}) {
  /** @type {Map<string, { token: string, centerId: string, principalId: string, identityGeneration: string, localDocId: string, allowedDir: string, entryPath: string, entryName: string, createdAt: number }>} */
  const sessions = new Map();

  function pruneExpired() {
    const ts = now();
    for (const [token, entry] of sessions.entries()) {
      if (ts - entry.createdAt > TOKEN_TTL_MS) {
        sessions.delete(token);
      }
    }
    while (sessions.size >= MAX_TOKENS) {
      const oldest = sessions.keys().next().value;
      if (!oldest) break;
      sessions.delete(oldest);
    }
  }

  function issue({
    centerId,
    principalId,
    identityGeneration,
    localDocId,
    entryPath,
  }) {
    if (!centerId || !principalId || !identityGeneration || !localDocId) {
      throw new Error("预览会话缺少有效的身份信息。");
    }
    if (typeof entryPath !== "string" || !isAbsolute(entryPath)) {
      throw new Error("HTML 文件路径无效。");
    }
    const linfo = lstatSync(entryPath);
    if (linfo.isSymbolicLink()) {
      throw new Error("不支持预览符号链接指向的 HTML 文件。");
    }
    const realEntry = realpathSync(entryPath);
    if (isSensitive(realEntry)) {
      throw new Error("不能预览敏感路径文件。");
    }
    const st = statSync(realEntry);
    if (!st.isFile()) {
      throw new Error("预览目标必须是普通 HTML 文件。");
    }
    const allowedDir = dirname(realEntry);
    const entryName = realEntry.slice(allowedDir.length).replace(/^[\\/]+/, "");

    pruneExpired();
    const token = randomBytes(32).toString("hex");
    sessions.set(token, {
      token,
      centerId,
      principalId,
      identityGeneration,
      localDocId,
      allowedDir,
      entryPath: realEntry,
      entryName,
      createdAt: now(),
    });
    return {
      token,
      url: `${PREVIEW_SCHEME}://${token}/${encodeURIComponent(entryName)}`,
    };
  }

  function revoke(token, scope) {
    if (typeof token !== "string") return false;
    const entry = sessions.get(token);
    if (!entry) return false;
    if (
      scope &&
      (entry.centerId !== scope.centerId ||
        entry.principalId !== scope.principalId)
    ) {
      return false;
    }
    sessions.delete(token);
    return true;
  }

  function revokePrincipal(centerId, principalId) {
    for (const [token, entry] of sessions.entries()) {
      if (entry.centerId === centerId && entry.principalId === principalId) {
        sessions.delete(token);
      }
    }
  }

  function revokeAll() {
    sessions.clear();
  }

  /**
   * Resolve a protocol request URL strictly inside the token's authorized dir.
   * Returns a plain response descriptor `{ status, headers, body }` so both
   * Electron's protocol handler and standalone unit tests can exercise it.
   */
  function resolveRequest(requestUrl, activeIdentity) {
    let url;
    try {
      url = new URL(requestUrl);
    } catch {
      return { status: 400, headers: {}, body: Buffer.from("Bad request") };
    }
    if (url.protocol !== `${PREVIEW_SCHEME}:`) {
      return { status: 403, headers: {}, body: Buffer.from("Forbidden") };
    }
    const token = url.host;
    const entry = sessions.get(token);
    if (!entry) {
      return { status: 404, headers: {}, body: Buffer.from("Preview expired") };
    }
    if (
      !activeIdentity ||
      activeIdentity.centerId !== entry.centerId ||
      activeIdentity.principalId !== entry.principalId ||
      activeIdentity.identityGeneration !== entry.identityGeneration
    ) {
      return { status: 403, headers: {}, body: Buffer.from("Identity mismatch") };
    }

    let decodedPath;
    try {
      decodedPath = decodeURIComponent(url.pathname.replace(/^\/+/, ""));
    } catch {
      return { status: 400, headers: {}, body: Buffer.from("Bad path") };
    }
    if (!decodedPath) decodedPath = entry.entryName;
    if (
      decodedPath.includes("\0") ||
      decodedPath.includes("\\") ||
      decodedPath.split("/").some((part) => part === "..")
    ) {
      return { status: 403, headers: {}, body: Buffer.from("Forbidden") };
    }

    const candidate = resolve(join(entry.allowedDir, decodedPath));
    if (!isWithinDirectory(entry.allowedDir, candidate, platform)) {
      return { status: 403, headers: {}, body: Buffer.from("Forbidden") };
    }
    let resolvedFile;
    try {
      const linfo = lstatSync(candidate);
      if (linfo.isSymbolicLink()) {
        return { status: 403, headers: {}, body: Buffer.from("Forbidden") };
      }
      resolvedFile = realpathSync(candidate);
    } catch {
      return { status: 404, headers: {}, body: Buffer.from("Not found") };
    }
    if (
      !isWithinDirectory(entry.allowedDir, resolvedFile, platform) ||
      isSensitive(resolvedFile)
    ) {
      return { status: 403, headers: {}, body: Buffer.from("Forbidden") };
    }
    const st = statSync(resolvedFile);
    if (!st.isFile()) {
      return { status: 404, headers: {}, body: Buffer.from("Not found") };
    }

    const asset = readAssetBounded(resolvedFile, MAX_PREVIEW_ASSET_BYTES);
    if (!asset) {
      return { status: 404, headers: {}, body: Buffer.from("Not found") };
    }
    if (asset.tooLarge) {
      return { status: 413, headers: {}, body: Buffer.from("Asset too large") };
    }
    const rawBody = asset.body;
    const ext = extname(resolvedFile).toLowerCase();
    const mime = MIME_BY_EXT[ext] ?? "application/octet-stream";
    const isHtmlLike = ext === ".html" || ext === ".htm" || ext === ".xhtml";
    const isSvg = ext === ".svg";
    const isEntryHtml = resolvedFile === entry.entryPath && isHtmlLike;
    const body = isEntryHtml
      ? injectBridge(rawBody, token, parentOrigin)
      : rawBody;
    const headers = {
      "content-type": mime,
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "cache-control": "no-store",
    };
    if (isEntryHtml) {
      headers["content-security-policy"] =
        "default-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob:; connect-src 'self' data: blob:; form-action 'none'; base-uri 'self';";
    } else if (isHtmlLike || isSvg) {
      headers["content-security-policy"] =
        "default-src 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; form-action 'none'; base-uri 'none';";
    }

    return {
      status: 200,
      headers,
      body,
    };
  }

  return {
    scheme: PREVIEW_SCHEME,
    issue,
    revoke,
    revokePrincipal,
    revokeAll,
    resolveRequest,
  };
}

module.exports = {
  PREVIEW_SCHEME,
  createLocalHtmlPreviewBroker,
};
