// Automated fixture only. The real receipt component runs in real Electron
// windows, without starting the Morphz application or using a user profile.
const { app, BrowserWindow, session } = require("electron");
const { basename, isAbsolute } = require("node:path");
const { lstatSync, readdirSync } = require("node:fs");

const profile = process.env.MORPHZ_RECEIPTS_NATIVE_PROFILE;
const origin = new URL(process.env.MORPHZ_RECEIPTS_NATIVE_ORIGIN ?? "");
if (
  !profile ||
  !isAbsolute(profile) ||
  !basename(profile).startsWith("morphz-native-receipts-") ||
  !lstatSync(profile).isDirectory() ||
  readdirSync(profile).length !== 0 ||
  origin.protocol !== "http:" ||
  origin.hostname !== "127.0.0.1" ||
  !origin.port ||
  origin.href !== origin.origin + "/"
)
  throw new Error("An isolated loopback receipt fixture is required");

app.setPath("userData", profile);
app.setName("Morphz automated read receipt fixture");
app.enableSandbox();
// Match CI's supported macOS compositor mode. These remain native windows;
// real focus and page visibility, not an emulated focus flag, drive the test.
app.disableHardwareAcceleration();

const entry = "/__read-receipts";
const second = "/__read-receipts-other";
const nativePageErrors = [];
const isolated = app.whenReady().then(() => {
  if (process.platform === "darwin") app.setActivationPolicy("regular");
  const isolated = session.fromPartition("persist:receipt-window-fixture");
  isolated.setPermissionRequestHandler((_contents, _permission, done) =>
    done(false),
  );
  isolated.setPermissionCheckHandler(() => false);
  isolated.webRequest.onBeforeRequest((details, done) => {
    const target = new URL(details.url);
    done({ cancel: target.origin !== origin.origin });
  });
  app.on("web-contents-created", (_event, contents) => {
    contents.on("render-process-gone", (_event, details) => {
      nativePageErrors.push(`renderer gone: ${details.reason}`);
    });
    contents.on("console-message", (event) => {
      if (event.level === "error") nativePageErrors.push(event.message);
    });
  });
  return isolated;
});

async function open(path) {
  if (path !== entry && path !== second) throw new Error("Unknown fixture");
  const window = new BrowserWindow({
    width: 840,
    height: 720,
    show: false,
    webPreferences: {
      session: await isolated,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  window.webContents.on("preload-error", (_event, _path, error) => {
    nativePageErrors.push(error.message);
  });
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-attach-webview", (event) =>
    event.preventDefault(),
  );
  window.show();
  await window.loadURL(new URL(path, origin).href);
  return window.id;
}

globalThis.openNativeReceiptWindow = open;
globalThis.nativeReceiptWindowErrors = nativePageErrors;
