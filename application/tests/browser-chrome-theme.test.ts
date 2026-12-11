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
    "#ececef",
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
