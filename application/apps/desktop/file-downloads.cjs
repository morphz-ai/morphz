const { trustedMainURL } = require("./security.cjs");

// Only the app's own Blob links can start a native save. A URL on its own
// is not proof of origin: embedded previews share the parent's WebContents.
function registerFileDownloads(session, getWindow, origin, dialog) {
  const prefix = `blob:${origin}/`;
  session.on("will-download", (event, item, contents) => {
    const win = getWindow();
    const url = item.getURL();
    if (
      !win ||
      win.isDestroyed() ||
      !contents ||
      contents !== win.webContents ||
      !trustedMainURL(contents.getURL(), origin) ||
      item.getInitiatorOrigin() !== origin ||
      !url.startsWith(prefix) ||
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(
        url.slice(prefix.length),
      ) ||
      item.getURLChain().length !== 1
    ) {
      event.preventDefault();
      return;
    }
    // Let Chromium own the data, save panel, permission and overwrite flow.
    // No arbitrary destination or executable-open API is exposed to the page.
    item.setSaveDialogOptions({
      title: "保存文件",
      buttonLabel: "保存",
      properties: ["showOverwriteConfirmation"],
    });
    item.once("done", (_event, state) => {
      if (state !== "interrupted" || getWindow() !== win || win.isDestroyed())
        return;
      void dialog.showMessageBox(win, {
        type: "error",
        message: "文件未能保存",
        detail: "请检查保存位置的写入权限和可用空间，然后重试。",
      });
    });
  });
}

module.exports = { registerFileDownloads };
