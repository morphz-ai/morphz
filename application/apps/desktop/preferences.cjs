const restorePath = "/__desktop_restore";
const emptyPage = () =>
  new Response("<!doctype html><meta charset=utf-8><title>Morphz</title>", {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": "default-src 'none'",
      "Cache-Control": "no-store",
    },
  });

function legacyOrigins(args) {
  const values = args
    .filter((arg) => arg.startsWith("--migrate-origin="))
    .map((arg) => arg.slice(17));
  if (values.length > 5) throw new Error("旧界面地址过多。");
  return [
    ...new Set(
      values.length
        ? values
        : ["http://127.0.0.1:65420", "http://127.0.0.1:65419"],
    ),
  ].map((value) => {
    const url = new URL(value);
    if (
      url.protocol !== "http:" ||
      url.hostname !== "127.0.0.1" ||
      Number(url.port) < 1024 ||
      url.pathname !== "/" ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      throw new Error("只能恢复明确的旧本机界面地址。");
    return url.origin;
  });
}
function preferenceSeed(previous, identity) {
  const prefix = `morphz:${identity.centerId}:${identity.principalId}:`;
  const legacyPrefix = `morphzwork:${identity.centerId}:${identity.principalId}:`;
  const merged = new Map();
  for (const entries of previous)
    for (const sourcePrefix of [prefix, legacyPrefix])
      for (const pair of entries) {
        if (!Array.isArray(pair) || pair.length !== 2) continue;
        const [key, value] = pair;
        if (
          typeof key !== "string" ||
          typeof value !== "string" ||
          !key.startsWith(sourcePrefix)
        )
          continue;
        const target = prefix + key.slice(sourcePrefix.length);
        if (!merged.has(target)) merged.set(target, value);
      }
  // Older builds did not persist a current-window marker. Recover the sole
  // window with real unsent content; never choose arbitrarily between drafts.
  const owners = new Set();
  for (const [key, value] of merged) {
    const match = /^draft:([a-f0-9-]{36}):inputs$/.exec(
      key.slice(prefix.length),
    );
    if (!match) continue;
    try {
      if (
        Object.values(JSON.parse(value)).some(
          (draft) =>
            draft &&
            (draft.body?.trim() ||
              draft.selection?.trim() ||
              draft.attachments?.length ||
              draft.textQuotes?.length ||
              draft.intent),
        )
      )
        owners.add(match[1]);
    } catch {}
  }
  if (!merged.has(prefix + "desktop:last-window") && owners.size === 1)
    merged.set(prefix + "desktop:last-window", [...owners][0]);
  return {
    prefix,
    legacyPrefix,
    entries: [...merged],
    draftOwners: [...owners],
  };
}

// Read only Chromium's existing origin storage. An in-process blank response
// prevents fetching/running the old application or contacting any old server.
async function collectLegacyPreferences(
  BrowserWindow,
  appSession,
  origins,
  identity,
) {
  const reader = new BrowserWindow({
    show: false,
    webPreferences: {
      session: appSession,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  reader.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  const values = [];
  appSession.protocol.handle("http", (request) =>
    origins.includes(new URL(request.url).origin)
      ? emptyPage()
      : new Response("Forbidden", { status: 403 }),
  );
  try {
    for (const origin of origins) {
      await reader.loadURL(origin + "/");
      values.push(
        await reader.webContents.executeJavaScript(
          "Object.entries(localStorage)",
        ),
      );
    }
    return preferenceSeed(values, identity);
  } finally {
    appSession.protocol.unhandle("http");
    reader.destroy();
  }
}

async function restorePreferences(window, seed) {
  await window.loadURL("morphz://app" + restorePath);
  return window.webContents.executeJavaScript(`(() => {
    const seed = ${JSON.stringify(seed)};
    let restored = 0;
    // Same-origin old names take priority over older HTTP-origin seed data.
    // Copy raw values only within this authenticated scope, never remove sources.
    const legacyPrefix = seed.legacyPrefix || seed.prefix.replace(/^morphz:/, 'morphzwork:');
    for (const [key, value] of Object.entries(localStorage)) {
      if (!key.startsWith(legacyPrefix)) continue;
      const target = seed.prefix + key.slice(legacyPrefix.length);
      if (localStorage.getItem(target) === null) { localStorage.setItem(target, value); restored++; }
    }
    for (const [key, value] of seed.entries) {
      if (localStorage.getItem(key) === null) { localStorage.setItem(key, value); restored++; }
    }
    // The current origin's marker is authoritative, even with an empty composer
    // or a quotes-only draft. An older origin must never retarget that window.
    const owner = localStorage.getItem(seed.prefix + 'desktop:last-window');
    if (!sessionStorage.getItem('morphz:window')) {
      const existing = sessionStorage.getItem('morphzwork:window');
      const selected = existing || owner;
      if (selected && /^[a-f0-9-]{36}$/.test(selected)) sessionStorage.setItem('morphz:window', selected);
    }
    return { restored, ownerRestored: !!owner, owner, draftOwners: seed.draftOwners || [] };
  })()`);
}
// Read the exact preference the owner confirmed in this Desktop profile.
// Never evaluate an IM payload, inspect a browser guest, or cache a revoked choice.
async function readOwnerApproval({ BrowserWindow, appSession, window, centerId, principalId }) {
  const { trustedMainURL, applicationOrigin } = require("./security.cjs");
  const origin = "morphz://app";
  const key = JSON.stringify(`${centerId}:${principalId}:composer-preferences`);
  const code = `(() => {
    const trusted =
      (location.protocol === "morphz:" && location.host === "app") ||
      (location.protocol === "http:" &&
        (location.hostname === "127.0.0.1" || location.hostname === "localhost"));
    if (!trusted) return;
    const raw = localStorage.getItem("morphz:" + ${key})
      ?? localStorage.getItem("morphzwork:" + ${key});
    if (raw) return JSON.parse(raw)?.approval;
  })()`;
  let reader;
  let timer;
  try {
    const read = async () => {
      let contents = window && !window.isDestroyed() && window.webContents;
      let isTrustedWindow = false;
      if (contents && contents.session === appSession) {
        try {
          const currentUrl = contents.getURL();
          const currentOrigin = applicationOrigin(new URL(currentUrl));
          isTrustedWindow =
            trustedMainURL(currentUrl, origin) ||
            (["http://127.0.0.1:65419", "http://127.0.0.1:65420"].includes(currentOrigin) &&
              trustedMainURL(currentUrl, currentOrigin));
        } catch {
          isTrustedWindow = false;
        }
      }
      if (!isTrustedWindow) {
        // macOS keeps the Host alive when the last window closes. The
        // existing empty, script-free restore document shares its partition.
        reader = new BrowserWindow({
          show: false, focusable: false, skipTaskbar: true,
          webPreferences: { session: appSession, sandbox: true, contextIsolation: true, nodeIntegration: false },
        });
        await reader.loadURL(origin + restorePath);
        contents = reader.webContents;
        if (contents.getURL() !== origin + restorePath) return;
      }
      return contents.executeJavaScriptInIsolatedWorld(1003, [{ code }]);
    };
    return await Promise.race([
      read(),
      new Promise((resolve) => { timer = setTimeout(resolve, 2000); }),
    ]);
  } catch {
    // During shutdown or a renderer crash, leave the Runtime policy in charge.
    return undefined;
  } finally {
    clearTimeout(timer);
    if (reader && !reader.isDestroyed()) reader.destroy();
  }
}
module.exports = {
  readOwnerApproval,
  restorePath,
  emptyPage,
  legacyOrigins,
  preferenceSeed,
  collectLegacyPreferences,
  restorePreferences,
};
