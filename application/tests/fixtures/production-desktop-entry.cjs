// Runs the real entry against isolated data; refuses an application TCP listener.
const { join, basename, isAbsolute } = require("node:path");
const { lstatSync, mkdirSync } = require("node:fs");
const fixture = process.env.MORPHZ_APP_EMBEDDED_FIXTURE;
if (
  !fixture ||
  !isAbsolute(fixture) ||
  !basename(fixture).startsWith("morphz-embedded-electron-") ||
  !lstatSync(fixture).isDirectory()
)
  throw new Error("A generated isolated fixture is required");
process.env.MORPHZ_APP_PROFILE = join(fixture, "profile");
process.env.MORPHZ_APP_DATA_DIR = join(fixture, "data");
// This fixture forbids TCP listeners, including the managed Runtime's
// temporary port probe. A preceding cargo build must not change the test
// topology. Explicit runtime.json connections still use the real bridge;
// scripts/managed-runtime-acceptance.test.mjs exercises spawning separately.
process.env.MORPHZ_APP_DISABLE_MANAGED_RUNTIME = "1";
// Most production smokes exercise an established workspace. Opt in to a
// genuinely fresh profile only when the smoke drives the onboarding UI.
if (process.env.MORPHZ_APP_E2E_FIRST_LAUNCH !== "1")
  mkdirSync(process.env.MORPHZ_APP_PROFILE, { recursive: true, mode: 0o700 });
const { Server } = require("node:net");
if (process.platform === "darwin") {
  require("electron").app.dock.setIcon = () => {
    throw new Error(
      "Use the bundled icon; a raw Dock override bypasses system normalization",
    );
  };
}
const listen = Server.prototype.listen;
let loopbackLocalApiListeners = 0;
Server.prototype.listen = function (...args) {
  if (typeof args[0] === "string") return listen.apply(this, args);
  const first = args[0];
  const port =
    typeof first === "object" && first !== null ? first.port : first;
  const host =
    typeof first === "object" && first !== null ? first.host : args[1];
  const allowedLocalApi =
    port === 0 && host === "127.0.0.1" && loopbackLocalApiListeners === 0;
  if (!allowedLocalApi)
    throw new Error(
      "Desktop must not open a non-loopback, fixed-port, or secondary TCP application listener",
    );
  loopbackLocalApiListeners++;
  return listen.apply(this, args);
};
// Test-only one-shot transport failure. It targets a real renderer app-view
// save, after the production bridge's trusted-main check, rather than creating
// a notice DOM node or invoking React state directly. Other calls use the real
// embedded connection and store, with no application TCP listener.
const applicationBridge = require("../../apps/desktop/application-bridge.cjs");
const registerApplicationBridge = applicationBridge.registerApplicationBridge;
applicationBridge.registerApplicationBridge = function (
  ipcMain,
  connection,
  ...options
) {
  const invoke = connection.invoke.bind(connection);
  connection.invoke = async function (request) {
    const fault = globalThis.__fixtureAppViewSaveConflict;
    if (
      fault?.remaining === 1 &&
      request?.method === "app-views.save" &&
      request.params?.state?.url === fault.url
    ) {
      fault.remaining = 0;
      fault.requests.push({ method: request.method, params: request.params });
      return {
        ok: false,
        error: { status: 409, code: "conflict", message: fault.message },
      };
    }
    return invoke(request);
  };
  return registerApplicationBridge(ipcMain, connection, ...options);
};
require("../../apps/desktop/main.cjs");
globalThis.__fixturePreferences = require("../../apps/desktop/preferences.cjs");
