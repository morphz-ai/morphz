import assert from "node:assert/strict";
import test from "node:test";
import {
  resolveBrowserChromeColor,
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

test("syncBrowserChromeTheme updates theme-color meta, background colors, and preserves desktop native material", () => {
  const meta = { name: "theme-color", content: "#000000" };
  const doc = {
    documentElement: {
      dataset: { startupPaint: "splash" } as Record<string, string>,
      style: { backgroundColor: "#000000" },
    },
    body: {
      style: { backgroundColor: "#000000" },
    },
    head: {
      appendChild() {},
    },
    querySelector(selector: string) {
      return selector === 'meta[name="theme-color"]' ? meta : null;
    },
    createElement() {
      return meta;
    },
  } as unknown as Document;

  syncBrowserChromeTheme("#edf5fc", { keepSplashPaint: false }, doc);
  assert.equal(meta.content, "#edf5fc");
  assert.equal(doc.documentElement.dataset.startupPaint, undefined);
  assert.equal(doc.documentElement.style.backgroundColor, "#edf5fc");
  assert.equal(doc.body.style.backgroundColor, "#edf5fc");

  doc.documentElement.dataset.nativeMaterial = "sidebar";
  doc.documentElement.style.backgroundColor = "transparent";
  doc.body.style.backgroundColor = "transparent";
  syncBrowserChromeTheme("#121214", { keepSplashPaint: false }, doc);
  assert.equal(meta.content, "#121214");
  assert.equal(doc.documentElement.style.backgroundColor, "transparent");
  assert.equal(doc.body.style.backgroundColor, "transparent");
});
