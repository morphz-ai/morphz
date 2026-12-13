const { createHash } = require("node:crypto");
const { persistentPartition } = require("./configuration.cjs");
const { trustedAppURL } = require("./security.cjs");
const { app, session } = require("electron");
const { join } = require("node:path");
const { statSync, writeFileSync, unlinkSync } = require("node:fs");

// One local preference per workspace and person. The guest cannot change it.
// Both the foreground webview and the separate task windows use this profile.
function browserAgentAccess(directory, key) {
  const disabled = join(directory, "browser-agent-disabled-" + key);
  const listeners = new Set();
  let enabled = !statSync(disabled, { throwIfNoEntry: false });
  return {
    get enabled() { return enabled; },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    set(value) {
      if (typeof value !== "boolean") throw new Error("浏览器设置无效。");
      if (value === enabled) return enabled;
      if (value) unlinkSync(disabled);
      else writeFileSync(disabled, "", { flag: "wx", mode: 0o600 });
      enabled = value;
      for (const listener of listeners) listener(value);
      return enabled;
    },
  };
}

function profileFor(boot, center) {
  const partition = persistentPartition(
    app.getPath("userData"),
    "browser-" +
      createHash("sha256")
        .update(boot.centerId + ":" + boot.principalId)
        .digest("hex"),
  );
  const profile = session.fromPartition(partition);
  if (!profile.__morphzSecured) {
    const routes = new Map();
    profile.__morphzSecured = routes;
    profile.setPermissionRequestHandler((_contents, _permission, cb) =>
      cb(false),
    );
    profile.setPermissionCheckHandler(() => false);
    profile.on("will-download", (event, item, contents) => {
      const route = contents && routes.get(contents.id);
      if (!route?.download(item)) event.preventDefault();
    });
    profile.webRequest.onBeforeRequest((details, callback) => {
      const route = routes.get(details.webContentsId);
      callback({
        cancel:
          trustedAppURL(details.url) ||
          trustedAppURL(details.url, center) ||
          !!(route && !route.request(details)),
      });
    });
  }
  const access = profile.__morphzAgentAccess ??= browserAgentAccess(
    app.getPath("userData"),
    createHash("sha256").update(JSON.stringify([boot.centerId, boot.principalId])).digest("hex"),
  );
  return { partition, profile, routes: profile.__morphzSecured, access };
}
module.exports = { profileFor, browserAgentAccess };
