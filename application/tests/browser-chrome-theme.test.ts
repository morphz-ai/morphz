import assert from "node:assert/strict";
import test from "node:test";
import {
  resolveBrowserChromeColor,
  resolveBrowserChromeScheme,
  syncBrowserChromeTheme,
} from "../apps/web/src/browser-chrome-theme.js";

test("resolveBrowserChromeColor matches splash, solid, and ambient backdrop themes", () => {
  assert.equal(
    resolveBrowserChromeColor({
      splashActive: true,
      welcomePending: false,
      ambientBackdropMode: "cosmos",
      effectiveDark: false,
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
      ambientBackdropMode: "cosmos",
      effectiveDark: true,
    }),
    "#050811",
  );
  assert.equal(
    resolveBrowserChromeColor({
      splashActive: false,
      welcomePending: false,
      ambientBackdropMode: "stars",
      effectiveDark: false,
    }),
    "#edf5fc",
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
      effectiveDark: false,
    }),
    "#ececef",
  );
});

test("resolveBrowserChromeScheme keeps dark during splash/welcome and tracks light/dark otherwise", () => {
  assert.equal(
    resolveBrowserChromeScheme({
      splashActive: true,
      welcomePending: false,
      effectiveDark: false,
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
  const doc = {
    documentElement: {
      dataset: { startupPaint: "splash" } as Record<string, string>,
      style: { backgroundColor: "#000000", colorScheme: "dark" },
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
    "#edf5fc",
    { keepSplashPaint: false, colorScheme: "light" },
    doc,
  );
  assert.equal(themeMeta.content, "#edf5fc");
  assert.equal(schemeMeta.content, "light");
  assert.equal(doc.documentElement.dataset.startupPaint, undefined);
  assert.equal(doc.documentElement.style.colorScheme, "light");
  assert.equal(doc.documentElement.style.backgroundColor, "#edf5fc");
  assert.equal(doc.body.style.backgroundColor, "#edf5fc");

  syncBrowserChromeTheme("#000000", { keepSplashPaint: true }, doc);
  assert.equal(themeMeta.content, "#000000");
  assert.equal(schemeMeta.content, "dark");
  assert.equal(doc.documentElement.dataset.startupPaint, "splash");
  assert.equal(doc.documentElement.style.colorScheme, "dark");
  assert.equal(doc.documentElement.style.backgroundColor, "#000000");
  assert.equal(doc.body.style.backgroundColor, "#000000");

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
});
