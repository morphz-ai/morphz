import { build } from "esbuild";
import { readFile, mkdir, writeFile, copyFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import sharp from "sharp";

const { values } = parseArgs({
  options: {
    fixture: { type: "boolean" },
    store: { type: "boolean" },
    "out-dir": { type: "string" },
  },
});
const source = "apps/browser-extension";
const out = resolve(values["out-dir"] ?? "dist", "browser-extension");
const test = Boolean(values.fixture);
const store = Boolean(values.store);
if (test && store) {
  throw new Error("--fixture and --store cannot be combined");
}
const extraOrigins = (process.env.MORPHZ_EXTENSION_ORIGINS ?? "")
  .split(",")
  .map((entry) => entry.trim())
  .filter(Boolean)
  .map((entry) => {
    const parsed = new URL(entry);
    const isLoopback =
      parsed.protocol === "http:" &&
      ["localhost", "127.0.0.1"].includes(parsed.hostname);
    if (
      (parsed.protocol !== "https:" && !isLoopback) ||
      parsed.pathname !== "/" ||
      parsed.search ||
      parsed.hash ||
      parsed.username ||
      parsed.password
    ) {
      throw new Error(
        `Invalid MORPHZ_EXTENSION_ORIGINS entry: ${entry} (expected bare https:// or loopback http:// origin)`,
      );
    }
    return parsed.origin;
  });
const centers = [
  "https://morphz.ai/*",
  "https://app.morphz.ai/*",
  "http://localhost/*",
  "http://127.0.0.1/*",
  ...new Set(extraOrigins.map((origin) => `${origin}/*`)),
];
const key = (await readFile(join(source, "public-key.txt"), "utf8")).trim();
const storeIcons = {
  16: "icons/icon-16.png",
  48: "icons/icon-48.png",
  128: "icons/icon-128.png",
};
const manifest = {
  manifest_version: 3,
  name: "Morphz",
  // The Chromium extension has its own update sequence, independent of Desktop.
  version: "0.1.4",
  description: "连接当前会话的浏览器工作区，在你授权的网站协助操作。",
  minimum_chrome_version: "120",
  ...(store ? {} : { key }),
  action: {
    default_title: "Morphz · 浏览器",
    default_popup: "popup.html",
    ...(store ? { default_icon: storeIcons } : {}),
  },
  icons: store ? storeIcons : { 128: "morphz.png" },
  permissions: [
    "storage",
    "scripting",
    "activeTab",
    "tabGroups",
    "webNavigation",
    "debugger",
    "nativeMessaging",
  ],
  optional_permissions: ["cookies", "downloads"],
  optional_host_permissions: ["https://*/*", "http://*/*"],
  externally_connectable: { matches: centers },
  content_scripts: [
    {
      matches: centers.flatMap((site) => [
        site.slice(0, -1) + "browser-connector.html",
        site.slice(0, -1) + "app/browser-connector.html",
      ]),
      all_frames: false,
      world: "ISOLATED",
      run_at: "document_start",
      js: ["operator-stream.js"],
    },
  ],
  background: { service_worker: "background.js" },
};
if (test) {
  manifest.name = "Morphz · Isolated QA";
  manifest.permissions.push(...manifest.optional_permissions);
  manifest.optional_permissions = [];
  manifest.host_permissions = ["http://127.0.0.1/*", "http://localhost/*"];
}
const path = test ? out + "-qa" : store ? out + "-store" : out;
await mkdir(path, { recursive: true });
const bundle = await build({
  entryPoints: {
    background: test
      ? "scripts/browser-extension-fixture.mjs"
      : join(source, "background.js"),
    popup: join(source, "popup.js"),
    "operator-stream": join(source, "operator-stream.js"),
  },
  bundle: true,
  format: "iife",
  platform: "browser",
  target: "chrome120",
  outdir: path,
  define: {
    __MORPHZ_EXTRA_CENTERS__: JSON.stringify([...new Set(extraOrigins)]),
  },
  metafile: true,
  legalComments: "inline",
});
if (!test) {
  for (const input of Object.keys(bundle.metafile.inputs)) {
    if (/^(?:scripts|tests)\//.test(input))
      throw Error("Unexpected test dependency in the extension: " + input);
  }
}
for (const name of ["popup.html", "popup.css"])
  await copyFile(join(source, name), join(path, name));
if (store) {
  await mkdir(join(path, "icons"), { recursive: true });
  for (const size of [16, 48, 128]) {
    await sharp("apps/web/public/morphz.png")
      .resize(size, size, { fit: "contain" })
      .png({ compressionLevel: 9 })
      .toFile(join(path, "icons", `icon-${size}.png`));
  }
} else {
  await copyFile("apps/web/public/morphz.png", join(path, "morphz.png"));
}
await copyFile("node_modules/zod/LICENSE", join(path, "ZOD-LICENSE.txt"));
await writeFile(
  join(path, "manifest.json"),
  JSON.stringify(manifest, null, 2) + "\n",
);
const id = store
  ? null
  : createHash("sha256")
      .update(Buffer.from(key, "base64"))
      .digest("hex")
      .slice(0, 32)
      .replace(/./g, (x) => String.fromCharCode(97 + parseInt(x, 16)));
console.log(JSON.stringify({ id, path, store }));
