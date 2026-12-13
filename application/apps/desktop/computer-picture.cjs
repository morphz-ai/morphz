const { trustedMainURL, webPreferences } = require("./security.cjs");

// A single one-use name for a blank picture surface. No other popup, URL
// or opener is allowed. Only the trusted main frame can ask to arm it.
const tickets = new WeakMap();
function armPicture(contents) {
  const name = "morphz-picture-" + require("node:crypto").randomUUID();
  tickets.set(contents, { name, until: Date.now() + 2000 });
  return name;
}
function computerPictureOptions(request, contents, origin) {
  const ticket = tickets.get(contents);
  const parentURL = contents.getURL();
  if (
    !trustedMainURL(parentURL, origin) ||
    request.url !== "about:blank" ||
    request.disposition !== "new-window" ||
    !ticket ||
    ticket.until < Date.now() ||
    request.frameName !== ticket.name ||
    request.features !== "popup" ||
    request.postBody
  )
    return { action: "deny" };
  tickets.delete(contents);
  return {
    action: "allow",
    overrideBrowserWindowOptions: {
      width: 480,
      height: 300,
      minWidth: 312,
      minHeight: 200,
      // Clicking the controls should not activate Desktop over the target app.
      ...(process.platform === "darwin" ? { type: "panel" } : {}),
      show: false,
      frame: false,
      resizable: true,
      alwaysOnTop: true,
      fullscreenable: false,
      skipTaskbar: true,
      title: "Morphz",
      webPreferences: {
        ...webPreferences,
        preload: require("node:path").join(
          __dirname,
          "computer-picture-preload.cjs",
        ),
        additionalArguments: [],
      },
    },
  };
}
function computerPictureHost(parent, origin) {
  const contents = parent.webContents;
  let picture;
  const close = () => {
    tickets.delete(contents);
    if (picture && !picture.isDestroyed()) picture.destroy();
    picture = undefined;
  };
  contents.setWindowOpenHandler((request) =>
    computerPictureOptions(request, contents, origin),
  );
  contents.on("did-create-window", (child, details) => {
    if (
      details.url !== "about:blank" ||
      !trustedMainURL(contents.getURL(), origin)
    ) {
      child.destroy();
      return;
    }
    close();
    picture = child;
    child.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    for (const event of [
      "will-navigate",
      "will-redirect",
      "will-attach-webview",
    ])
      child.webContents.on(event, (e) => e.preventDefault());
    child.setMenu(null);
    const { workArea } = require("electron").screen.getDisplayMatching(
      parent.getBounds(),
    );
    const [width, height] = child.getSize();
    child.setPosition(
      workArea.x + Math.max(0, workArea.width - width - 18),
      workArea.y + Math.max(0, workArea.height - height - 18),
    );
    child.setAlwaysOnTop(true, "floating");
    child.showInactive();
  });
  contents.on("destroyed", close);
  return close;
}
module.exports = { armPicture, computerPictureHost, computerPictureOptions };
