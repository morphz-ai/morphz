const { createHash } = require("node:crypto");
const { persistentPartition } = require("./configuration.cjs");
const { trustedAppURL } = require("./security.cjs");
const { app, session } = require("electron");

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
  return { partition, profile, routes: profile.__morphzSecured };
}
module.exports = { profileFor };
