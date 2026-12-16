const { createHash } = require("node:crypto");
const { basename } = require("node:path");

const ALLOWED_AIRGAPPED_PREFIXES = ["morphz://app/", "data:", "blob:"];
const DEFAULT_MAX_FILE_BYTES = 10 * 1024 * 1024;

function isAirGappedUrlAllowed(url) {
  if (typeof url !== "string" || url.length === 0) return false;
  return ALLOWED_AIRGAPPED_PREFIXES.some((prefix) => url.startsWith(prefix));
}

function airGappedPartitionName(appId, principalId) {
  const digest = createHash("sha256")
    .update(JSON.stringify(["morphz-airgapped-partition/v1", appId, principalId]))
    .digest("hex")
    .slice(0, 24);
  return `persist:morphz-app-airgapped-${digest}`;
}

function configureAirGappedSession(ses, options = {}) {
  const onBlocked =
    typeof options.onBlocked === "function" ? options.onBlocked : null;

  if (ses && ses.webRequest && typeof ses.webRequest.onBeforeRequest === "function") {
    ses.webRequest.onBeforeRequest((details, callback) => {
      const url = details && typeof details.url === "string" ? details.url : "";
      if (isAirGappedUrlAllowed(url)) {
        callback({ cancel: false });
        return;
      }
      if (onBlocked) {
        try {
          onBlocked(url);
        } catch {
          // Audit hook errors never relax blocking.
        }
      }
      callback({ cancel: true });
    });
  }

  if (ses && typeof ses.setPermissionRequestHandler === "function") {
    ses.setPermissionRequestHandler((_wc, _perm, callback) => {
      callback(false);
    });
  }

  if (ses && typeof ses.setPermissionCheckHandler === "function") {
    ses.setPermissionCheckHandler(() => false);
  }

  if (ses && typeof ses.setProxy === "function") {
    void Promise.resolve(
      ses.setProxy({
        mode: "fixed_servers",
        proxyRules: "http=127.0.0.1:0;https=127.0.0.1:0",
      }),
    ).catch(() => {});
  }

  return ses;
}

function guardAirGappedWebContents(webContents, options = {}) {
  const onBlocked =
    typeof options.onBlocked === "function" ? options.onBlocked : null;

  if (webContents && typeof webContents.setWindowOpenHandler === "function") {
    webContents.setWindowOpenHandler((details) => {
      if (onBlocked && details && typeof details.url === "string") {
        try {
          onBlocked(details.url);
        } catch {}
      }
      return { action: "deny" };
    });
  }

  if (webContents && typeof webContents.on === "function") {
    webContents.on("will-navigate", (event, destination) => {
      if (!isAirGappedUrlAllowed(destination)) {
        if (onBlocked) {
          try {
            onBlocked(destination);
          } catch {}
        }
        if (event && typeof event.preventDefault === "function") {
          event.preventDefault();
        }
      }
    });
    webContents.on("will-redirect", (event, destination) => {
      if (!isAirGappedUrlAllowed(destination)) {
        if (onBlocked) {
          try {
            onBlocked(destination);
          } catch {}
        }
        if (event && typeof event.preventDefault === "function") {
          event.preventDefault();
        }
      }
    });
  }

  return webContents;
}

function sanitizeExportBasename(rawName) {
  const raw = typeof rawName === "string" ? rawName.trim() : "";
  const base = basename(raw).replace(/[\x00-\x1f\x7f<>:"/\\|?*]/g, "_");
  return base.length > 0 ? base.slice(0, 128) : "export.txt";
}

function createControlledDesktopProxy(deps) {
  const maxReadBytes =
    typeof deps.maxReadBytes === "number" && deps.maxReadBytes > 0
      ? deps.maxReadBytes
      : DEFAULT_MAX_FILE_BYTES;
  const maxWriteBytes =
    typeof deps.maxWriteBytes === "number" && deps.maxWriteBytes > 0
      ? deps.maxWriteBytes
      : DEFAULT_MAX_FILE_BYTES;

  return {
    async pickFile(options = {}) {
      const multi = Boolean(options.multiSelections);
      const filters = Array.isArray(options.filters) ? options.filters : undefined;
      const result = await deps.showOpenDialog({
        properties: multi ? ["openFile", "multiSelections"] : ["openFile"],
        ...(filters ? { filters } : {}),
      });
      if (!result || result.canceled || !Array.isArray(result.filePaths) || result.filePaths.length === 0) {
        return { canceled: true, files: [] };
      }
      const files = [];
      const selectedPaths = multi ? result.filePaths : [result.filePaths[0]];
      for (const filePath of selectedPaths) {
        const raw = await deps.readFile(filePath);
        const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
        if (buf.byteLength > maxReadBytes) {
          throw new Error(`Selected file exceeds ${maxReadBytes} byte limit.`);
        }
        files.push({
          name: basename(filePath),
          byteLength: buf.byteLength,
          contentBase64: buf.toString("base64"),
        });
      }
      return { canceled: false, files };
    },

    async exportFile(request) {
      const safeName = sanitizeExportBasename(request && request.suggestedName);
      const encoding = request && request.encoding === "base64" ? "base64" : "utf8";
      const content =
        request && typeof request.content === "string" ? request.content : "";
      const buf = Buffer.from(content, encoding);
      if (buf.byteLength > maxWriteBytes) {
        throw new Error(`Export payload exceeds ${maxWriteBytes} byte limit.`);
      }
      const result = await deps.showSaveDialog({
        defaultPath: safeName,
        properties: ["showOverwriteConfirmation"],
      });
      if (!result || result.canceled || typeof result.filePath !== "string" || !result.filePath) {
        return { canceled: true, exported: false };
      }
      await deps.writeFile(result.filePath, buf);
      return {
        canceled: false,
        exported: true,
        fileName: basename(result.filePath),
        byteLength: buf.byteLength,
      };
    },
  };
}

module.exports = {
  ALLOWED_AIRGAPPED_PREFIXES,
  airGappedPartitionName,
  configureAirGappedSession,
  createControlledDesktopProxy,
  guardAirGappedWebContents,
  isAirGappedUrlAllowed,
  sanitizeExportBasename,
};
