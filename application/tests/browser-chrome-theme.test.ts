import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import {
  resolveBrowserChromeColor,
  resolveBrowserChromeScheme,
  syncBrowserChromeTheme,
} from "../apps/web/src/browser-chrome-theme.js";
import { appContentSecurityPolicy } from "../packages/core/src/resource-policy.js";
import {
  STARTUP_THEME_SYNC_CSP_HASH,
  STARTUP_THEME_SYNC_SCRIPT,
} from "../packages/core/src/startup-theme-sync.js";

test("resolveBrowserChromeColor matches splash, solid, and ambient backdrop themes", () => {
  assert.equal(
    resolveBrowserChromeColor({
      splashActive: true,
      welcomePending: false,
      ambientBackdropMode: "butterfly",
      effectiveDark: false,
    }),
    "#f3f6fa",
  );
  assert.equal(
    resolveBrowserChromeColor({
      splashActive: true,
      welcomePending: false,
      ambientBackdropMode: "butterfly",
      effectiveDark: true,
    }),
    "#000000",
  );
  assert.equal(
    resolveBrowserChromeColor({
      splashActive: false,
      welcomePending: true,
      ambientBackdropMode: undefined,
      effectiveDark: false,
    }),
    "#000000",
  );
  assert.equal(
    resolveBrowserChromeColor({
      splashActive: false,
      welcomePending: false,
      ambientBackdropMode: "butterfly",
      effectiveDark: true,
    }),
    "#000000",
  );
  assert.equal(
    resolveBrowserChromeColor({
      splashActive: false,
      welcomePending: false,
      ambientBackdropMode: "scenery",
      effectiveDark: false,
    }),
    "#f3f6fa",
  );
  assert.equal(
    resolveBrowserChromeColor({
      splashActive: false,
      welcomePending: false,
      ambientBackdropMode: "scenery",
      effectiveDark: false,
      compactViewport: true,
    }),
    "#f3f6fa",
  );
  assert.equal(
    resolveBrowserChromeColor({
      splashActive: false,
      welcomePending: false,
      ambientBackdropMode: "butterfly",
      effectiveDark: true,
      compactViewport: true,
    }),
    "#000000",
  );
  assert.equal(
    resolveBrowserChromeColor({
      splashActive: false,
      welcomePending: false,
      ambientBackdropMode: undefined,
      effectiveDark: true,
    }),
    "#121214",
  );
  assert.equal(
    resolveBrowserChromeColor({
      splashActive: false,
      welcomePending: false,
      ambientBackdropMode: undefined,
      effectiveDark: true,
      compactViewport: true,
    }),
    "#000000",
  );
  assert.equal(
    resolveBrowserChromeColor({
      splashActive: false,
      welcomePending: false,
      ambientBackdropMode: undefined,
      effectiveDark: false,
    }),
    "#f3f3f6",
  );
  assert.equal(
    resolveBrowserChromeColor({
      splashActive: false,
      welcomePending: false,
      ambientBackdropMode: undefined,
      effectiveDark: false,
      compactViewport: true,
    }),
    "#ffffff",
  );
});

test("resolveBrowserChromeScheme tracks light/dark splash and keeps dark during welcomePending", () => {
  assert.equal(
    resolveBrowserChromeScheme({
      splashActive: true,
      welcomePending: false,
      effectiveDark: false,
    }),
    "light",
  );
  assert.equal(
    resolveBrowserChromeScheme({
      splashActive: true,
      welcomePending: false,
      effectiveDark: true,
    }),
    "dark",
  );
  assert.equal(
    resolveBrowserChromeScheme({
      splashActive: false,
      welcomePending: true,
      effectiveDark: false,
    }),
    "dark",
  );
  assert.equal(
    resolveBrowserChromeScheme({
      splashActive: false,
      welcomePending: false,
      effectiveDark: true,
    }),
    "dark",
  );
  assert.equal(
    resolveBrowserChromeScheme({
      splashActive: false,
      welcomePending: false,
      effectiveDark: false,
    }),
    "light",
  );
});

test("syncBrowserChromeTheme updates color-scheme, theme-color, background colors, and preserves desktop native material", () => {
  const themeMeta = { name: "theme-color", content: "#000000" };
  const schemeMeta = { name: "color-scheme", content: "dark" };
  const props: Record<string, string> = {};
  const doc = {
    documentElement: {
      dataset: { startupPaint: "splash", splashTheme: "dark" } as Record<string, string>,
      style: {
        backgroundColor: "#000000",
        colorScheme: "dark",
        setProperty(name: string, value: string) {
          props[name] = value;
        },
      },
    },
    body: {
      style: { backgroundColor: "#000000" },
    },
    head: {
      appendChild() {},
    },
    querySelector(selector: string) {
      if (selector === 'meta[name="theme-color"]') return themeMeta;
      if (selector === 'meta[name="color-scheme"]') return schemeMeta;
      return null;
    },
    createElement() {
      return { name: "", content: "" };
    },
  } as unknown as Document;

  syncBrowserChromeTheme(
    "#f3f6fa",
    { keepSplashPaint: false, colorScheme: "light" },
    doc,
  );
  assert.equal(themeMeta.content, "#f3f6fa");
  assert.equal(schemeMeta.content, "light");
  assert.equal(doc.documentElement.dataset.startupPaint, undefined);
  assert.equal(doc.documentElement.dataset.splashTheme, undefined);
  assert.equal(doc.documentElement.style.colorScheme, "light");
  assert.equal(doc.documentElement.style.backgroundColor, "#f3f6fa");
  assert.equal(doc.body.style.backgroundColor, "#f3f6fa");
  assert.equal(props["--studio-browser-chrome"], "#f3f6fa");

  syncBrowserChromeTheme(
    "#f3f6fa",
    { keepSplashPaint: true, colorScheme: "light" },
    doc,
  );
  assert.equal(themeMeta.content, "#f3f6fa");
  assert.equal(schemeMeta.content, "light");
  assert.equal(doc.documentElement.dataset.startupPaint, "splash");
  assert.equal(doc.documentElement.dataset.splashTheme, "light");
  assert.equal(doc.documentElement.style.colorScheme, "light");
  assert.equal(doc.documentElement.style.backgroundColor, "#f3f6fa");
  assert.equal(doc.body.style.backgroundColor, "#f3f6fa");
  assert.equal(props["--studio-browser-chrome"], "#f3f6fa");

  syncBrowserChromeTheme("#000000", { keepSplashPaint: true }, doc);
  assert.equal(themeMeta.content, "#000000");
  assert.equal(schemeMeta.content, "dark");
  assert.equal(doc.documentElement.dataset.startupPaint, "splash");
  assert.equal(doc.documentElement.dataset.splashTheme, "dark");
  assert.equal(doc.documentElement.style.colorScheme, "dark");
  assert.equal(doc.documentElement.style.backgroundColor, "#000000");
  assert.equal(doc.body.style.backgroundColor, "#000000");
  assert.equal(props["--studio-browser-chrome"], "#000000");

  doc.documentElement.dataset.nativeMaterial = "sidebar";
  doc.documentElement.style.backgroundColor = "transparent";
  doc.body.style.backgroundColor = "transparent";
  syncBrowserChromeTheme(
    "#121214",
    { keepSplashPaint: false, colorScheme: "dark" },
    doc,
  );
  assert.equal(themeMeta.content, "#121214");
  assert.equal(schemeMeta.content, "dark");
  assert.equal(doc.documentElement.style.backgroundColor, "transparent");
  assert.equal(doc.body.style.backgroundColor, "transparent");
  assert.equal(props["--studio-browser-chrome"], "#121214");
});

test("syncBrowserChromeTheme skips redundant root style writes when already synced", () => {
  let setPropertyCount = 0;
  let rootBgWrites = 0;
  let bodyBgWrites = 0;
  let rootBg = "#000000";
  let bodyBg = "#000000";
  const themeMeta = { name: "theme-color", content: "#000000" };
  const schemeMeta = { name: "color-scheme", content: "dark" };
  const doc = {
    documentElement: {
      dataset: { startupPaint: "splash", splashTheme: "dark" } as Record<string, string>,
      style: {
        colorScheme: "dark",
        get backgroundColor() {
          return rootBg;
        },
        set backgroundColor(value: string) {
          rootBg = value;
          rootBgWrites += 1;
        },
        getPropertyValue(name: string) {
          return name === "--studio-browser-chrome" ? "#000000" : "";
        },
        setProperty() {
          setPropertyCount += 1;
        },
      },
    },
    body: {
      style: {
        get backgroundColor() {
          return bodyBg;
        },
        set backgroundColor(value: string) {
          bodyBg = value;
          bodyBgWrites += 1;
        },
      },
    },
    head: { appendChild() {} },
    querySelector(selector: string) {
      if (selector === 'meta[name="theme-color"]') return themeMeta;
      if (selector === 'meta[name="color-scheme"]') return schemeMeta;
      return null;
    },
    querySelectorAll(selector: string) {
      if (selector === 'meta[name="theme-color"]') return [themeMeta];
      return [];
    },
    createElement() {
      return { name: "", content: "" };
    },
  } as unknown as Document;

  syncBrowserChromeTheme("#000000", { keepSplashPaint: true, colorScheme: "dark" }, doc);
  assert.equal(setPropertyCount, 0);
  assert.equal(rootBgWrites, 0);
  assert.equal(bodyBgWrites, 0);
});

function createSyncHarness(options: {
  storedHint?: string | null;
  systemDark?: boolean;
  welcomePending?: boolean;
  nativeMaterial?: string;
  innerWidth?: number;
  visualViewport?: { height: number; offsetTop: number; scale?: number };
}) {
  const props: Record<string, string> = {};
  const metas: Array<{
    name: string;
    content: string;
    media?: string;
    parentNode?: { removeChild: (node: unknown) => void };
    removeAttribute: (attr: string) => void;
  }> = [];
  const head = {
    appendChild(node: (typeof metas)[number]) {
      node.parentNode = head;
      metas.push(node);
    },
    removeChild(node: unknown) {
      const idx = metas.indexOf(node as (typeof metas)[number]);
      if (idx >= 0) metas.splice(idx, 1);
    },
  };
  const makeMeta = (name: string, content: string, media?: string) => {
    const meta = {
      name,
      content,
      media,
      parentNode: head,
      removeAttribute(attr: string) {
        if (attr === "media") delete meta.media;
      },
    };
    return meta;
  };
  metas.push(
    makeMeta("color-scheme", "light dark"),
    makeMeta("theme-color", "#f3f6fa", "(prefers-color-scheme: light)"),
    makeMeta("theme-color", "#000000", "(prefers-color-scheme: dark)"),
  );
  const root = {
    dataset: {
      startupPaint: "splash",
      ...(options.nativeMaterial ? { nativeMaterial: options.nativeMaterial } : {}),
    } as Record<string, string>,
    style: {
      colorScheme: "",
      backgroundColor: "",
      setProperty(name: string, value: string) {
        props[name] = value;
      },
    },
  };
  const document = {
    documentElement: root,
    head,
    querySelector(selector: string) {
      if (selector === 'meta[name="color-scheme"]') {
        return metas.find((m) => m.name === "color-scheme") ?? null;
      }
      if (selector === 'meta[name="theme-color"]') {
        return metas.find((m) => m.name === "theme-color") ?? null;
      }
      return null;
    },
    querySelectorAll(selector: string) {
      if (selector === 'meta[name="theme-color"]') {
        return metas.filter((m) => m.name === "theme-color");
      }
      return [];
    },
    createElement() {
      return makeMeta("", "");
    },
  };
  const windowObj: Record<string, unknown> = {
    localStorage: {
      getItem: (key: string) =>
        key === "morphz:appearance-hint" ? (options.storedHint ?? null) : null,
    },
    matchMedia: (query: string) => ({
      matches:
        query === "(prefers-color-scheme: dark)" && Boolean(options.systemDark),
    }),
    innerWidth: options.innerWidth ?? 1280,
    ...(options.visualViewport ? { visualViewport: options.visualViewport } : {}),
    ...(options.welcomePending
      ? { morphzDesktop: { cloud: { initialWelcomePending: true } } }
      : {}),
  };
  const context = { window: windowObj, document };
  runInNewContext(STARTUP_THEME_SYNC_SCRIPT, context);
  return {
    root,
    props,
    themeMetas: metas.filter((m) => m.name === "theme-color"),
    schemeMeta: metas.find((m) => m.name === "color-scheme"),
  };
}

test("STARTUP_THEME_SYNC_SCRIPT overrides system light with stored dark before first paint", () => {
  const res = createSyncHarness({ storedHint: "dark", systemDark: false });
  assert.equal(res.root.dataset.splashTheme, "dark");
  assert.equal(res.root.style.colorScheme, "dark");
  assert.equal(res.root.style.backgroundColor, "#000000");
  assert.equal(res.props["--studio-browser-chrome"], "#000000");
  assert.equal(res.schemeMeta?.content, "dark");
  assert.equal(res.themeMetas.length, 1);
  assert.equal(res.themeMetas[0]?.content, "#000000");
  assert.equal(res.themeMetas[0]?.media, undefined);
});

test("STARTUP_THEME_SYNC_SCRIPT overrides system dark with stored light before first paint", () => {
  const res = createSyncHarness({ storedHint: "light", systemDark: true });
  assert.equal(res.root.dataset.splashTheme, "light");
  assert.equal(res.root.style.colorScheme, "light");
  assert.equal(res.root.style.backgroundColor, "#f3f6fa");
  assert.equal(res.props["--studio-browser-chrome"], "#f3f6fa");
  assert.equal(res.schemeMeta?.content, "light");
  assert.equal(res.themeMetas.length, 1);
  assert.equal(res.themeMetas[0]?.content, "#f3f6fa");
  assert.equal(res.themeMetas[0]?.media, undefined);
});

test("STARTUP_THEME_SYNC_SCRIPT follows prefers-color-scheme when hint is missing or system", () => {
  const missingDark = createSyncHarness({ storedHint: null, systemDark: true });
  assert.equal(missingDark.root.dataset.splashTheme, "dark");
  assert.equal(missingDark.themeMetas[0]?.content, "#000000");

  const systemLight = createSyncHarness({ storedHint: "system", systemDark: false });
  assert.equal(systemLight.root.dataset.splashTheme, "light");
  assert.equal(systemLight.themeMetas[0]?.content, "#f3f6fa");
});

test("STARTUP_THEME_SYNC_SCRIPT forces dark on initialWelcomePending and respects sidebar material", () => {
  const res = createSyncHarness({
    storedHint: "light",
    systemDark: false,
    welcomePending: true,
    nativeMaterial: "sidebar",
  });
  assert.equal(res.root.dataset.splashTheme, "dark");
  assert.equal(res.root.style.colorScheme, "dark");
  assert.equal(res.root.style.backgroundColor, "");
  assert.equal(res.themeMetas[0]?.content, "#000000");
});

test("STARTUP_THEME_SYNC_SCRIPT primes mobile visual viewport properties synchronously", () => {
  const res = createSyncHarness({
    storedHint: "dark",
    innerWidth: 390,
    visualViewport: { height: 744.4, offsetTop: 0, scale: 1 },
  });
  assert.equal(res.props["--visual-viewport-height"], "744px");
  assert.equal(res.props["--visual-viewport-offset-top"], "0px");
});

test("STARTUP_THEME_SYNC_CSP_HASH matches script bytes and is allowed by strict appContentSecurityPolicy", () => {
  const actualHash = `sha256-${createHash("sha256")
    .update(STARTUP_THEME_SYNC_SCRIPT)
    .digest("base64")}`;
  assert.equal(actualHash, STARTUP_THEME_SYNC_CSP_HASH);
  assert.ok(appContentSecurityPolicy.includes(`'${STARTUP_THEME_SYNC_CSP_HASH}'`));
  assert.ok(!appContentSecurityPolicy.includes("script-src 'self' 'wasm-unsafe-eval' 'unsafe-inline'"));
});

test("syncBrowserChromeTheme treats browser-normalized rgb body background as synced and updates on theme switch", () => {
  let chromeVar = "#000000";
  let bodyBg = "rgb(0, 0, 0)";
  let rootBg = "rgb(0, 0, 0)";
  let bodyWrites = 0;
  let rootBgWrites = 0;
  let setPropertyCount = 0;
  const themeMeta = { name: "theme-color", content: "#000000" };
  const schemeMeta = { name: "color-scheme", content: "dark" };
  const doc = {
    documentElement: {
      dataset: { startupPaint: "splash", splashTheme: "dark" } as Record<string, string>,
      style: {
        colorScheme: "dark",
        get backgroundColor() {
          return rootBg;
        },
        set backgroundColor(value: string) {
          rootBg = value;
          rootBgWrites += 1;
        },
        getPropertyValue(name: string) {
          return name === "--studio-browser-chrome" ? chromeVar : "";
        },
        setProperty(name: string, value: string) {
          if (name === "--studio-browser-chrome") {
            chromeVar = value;
          }
          setPropertyCount += 1;
        },
      },
    },
    body: {
      style: {
        get backgroundColor() {
          return bodyBg;
        },
        set backgroundColor(value: string) {
          bodyBg = value;
          bodyWrites += 1;
        },
      },
    },
    head: { appendChild() {} },
    querySelector(selector: string) {
      if (selector === 'meta[name="theme-color"]') return themeMeta;
      if (selector === 'meta[name="color-scheme"]') return schemeMeta;
      return null;
    },
    querySelectorAll(selector: string) {
      if (selector === 'meta[name="theme-color"]') return [themeMeta];
      return [];
    },
    createElement() {
      return { name: "", content: "" };
    },
  } as unknown as Document;

  syncBrowserChromeTheme("#000000", { keepSplashPaint: true, colorScheme: "dark" }, doc);
  assert.equal(setPropertyCount, 0);
  assert.equal(rootBgWrites, 0);
  assert.equal(bodyWrites, 0);

  syncBrowserChromeTheme("#f3f6fa", { keepSplashPaint: true, colorScheme: "light" }, doc);
  assert.equal(setPropertyCount, 1);
  assert.equal(rootBgWrites, 1);
  assert.equal(bodyWrites, 1);
  assert.equal(chromeVar, "#f3f6fa");
  assert.equal(bodyBg, "#f3f6fa");

  doc.documentElement.dataset.nativeMaterial = "sidebar";
  rootBg = "#000000";
  bodyBg = "#000000";
  syncBrowserChromeTheme(
    "#f3f3f6",
    { keepSplashPaint: false, colorScheme: "light" },
    doc,
  );
  assert.equal(rootBg, "");
  assert.equal(bodyBg, "");
  assert.equal(themeMeta.content, "#f3f3f6");
  assert.equal(chromeVar, "#f3f3f6");
});

test("shell.css keeps startup shell chrome synced and preserves fixed iOS Safari splash edge sampling", () => {
  const testDir = dirname(fileURLToPath(import.meta.url));
  const shellCss = readFileSync(
    resolve(testDir, "../apps/web/src/styles/shell.css"),
    "utf8",
  );

  const splashShellRule = shellCss.match(
    /html\[data-startup-paint="splash"\]:not\(\[data-native-material="sidebar"\]\)\s+\.startup-workspace-shell\s*\{([^}]*)\}/u,
  );
  assert.ok(splashShellRule, "expected splash startup-workspace-shell rule");
  assert.ok(!splashShellRule[1]!.includes("var(--studio-shell)"));

  const baseOverlayRule = shellCss.match(
    /\.startup-splash-overlay\s*\{([^}]*)\}/u,
  );
  assert.ok(baseOverlayRule, "expected base .startup-splash-overlay rule");
  assert.ok(!baseOverlayRule[1]!.includes("will-change"));

  const exitingOverlayRule = shellCss.match(
    /\.startup-splash-overlay\[data-phase="exiting"\]\s*\{([^}]*)\}/u,
  );
  assert.ok(exitingOverlayRule, "expected exiting .startup-splash-overlay rule");
  assert.match(exitingOverlayRule[1]!, /will-change:\s*opacity,\s*transform;/u);

  const mobileStart = shellCss.indexOf(
    "@media (max-width: 560px) {\n    .startup-workspace-shell {",
  );
  assert.ok(mobileStart >= 0, "expected mobile splash media query block");
  const mobileBlock = shellCss.slice(mobileStart, mobileStart + 1800);
  assert.ok(!mobileBlock.includes("var(--studio-shell)"));
  assert.match(
    mobileBlock,
    /\.startup-splash-overlay::before,\s*\.startup-splash-overlay::after\s*\{\s*position:\s*fixed;\s*\}/u,
  );
  assert.match(
    mobileBlock,
    /\.startup-splash-overlay::before\s*\{[^}]*height:\s*max\(6px,\s*env\(safe-area-inset-top,\s*0px\)\);/u,
  );
  assert.match(
    mobileBlock,
    /\.startup-splash-overlay::after\s*\{[^}]*height:\s*max\(6px,\s*env\(safe-area-inset-bottom,\s*0px\)\);/u,
  );
});
