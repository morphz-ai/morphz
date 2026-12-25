import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const appDir = resolve(fileURLToPath(new URL("./", import.meta.url)));
const manifestPath = join(appDir, "manifest.json");

const ASSET_SPECS = [
  { path: "ui/index.html", mediaType: "text/html;charset=utf-8" },
  { path: "ui/app.css", mediaType: "text/css;charset=utf-8" },
  { path: "ui/app.js", mediaType: "application/javascript;charset=utf-8" },
];

const assets = ASSET_SPECS.map((spec) => {
  const buf = readFileSync(join(appDir, spec.path));
  return {
    path: spec.path,
    mediaType: spec.mediaType,
    sha256: createHash("sha256").update(buf).digest("hex"),
    byteLength: buf.byteLength,
  };
});

const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
const entry = assets.find((a) => a.path === "ui/index.html");
manifest.ui = {
  ...(manifest.ui ?? {}),
  entry: "ui/index.html",
  mode: "multi-asset",
  packageVersion: manifest.version,
  sha256: entry.sha256,
  assets,
};

writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
console.log(
  JSON.stringify({
    type: "reader_manifest_synced",
    version: manifest.version,
    assetCount: assets.length,
    entrySha256: entry.sha256,
  }),
);
