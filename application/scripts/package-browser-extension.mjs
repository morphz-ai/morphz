// Run in application/ with node scripts/package-browser-extension.mjs [--store] [--out-dir PATH].
// Verify both deliverables in that directory with shasum -a 256 -c <name>.sha256.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { buffer } from "node:stream/consumers";
import { parseArgs } from "node:util";
import { crc32 } from "node:zlib";
import { zipSync } from "fflate";
import sharp from "sharp";
import { fromBufferPromise } from "yauzl";

const { values } = parseArgs({
  options: { "out-dir": { type: "string" }, store: { type: "boolean" } },
});
const store = Boolean(values.store);
const app = resolve(import.meta.dirname, "..");
const output = resolve(values["out-dir"] ?? join(app, "dist"));
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const baseFiles = [
  "LICENSE",
  "NOTICE",
  "ZOD-LICENSE.txt",
  "background.js",
  "manifest.json",
  "operator-stream.js",
  "popup.css",
  "popup.html",
  "popup.js",
];
const files = store
  ? [
      ...baseFiles,
      "icons/icon-128.png",
      "icons/icon-16.png",
      "icons/icon-48.png",
    ].sort()
  : [...baseFiles, "morphz.png"].sort();

async function collectFiles(dir, prefix = "") {
  const entries = await readdir(dir, { withFileTypes: true });
  const out = [];
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      out.push(...(await collectFiles(join(dir, entry.name), rel)));
    } else if (entry.isFile()) {
      out.push(rel);
    } else {
      throw new Error(`Unexpected non-file entry: ${rel}`);
    }
  }
  return out;
}

async function build(staging) {
  // The regular developer build and the QA build may coexist, or contain
  // stale files. Never package either directory or forward caller flags.
  const args = ["scripts/browser-extension-build.mjs", "--out-dir", staging];
  if (store) args.push("--store");
  const result = JSON.parse(
    execFileSync(process.execPath, args, { cwd: app, encoding: "utf8" }),
  );
  const source = join(
    staging,
    store ? "browser-extension-store" : "browser-extension",
  );
  assert.equal(result.path, source);
  if (store) {
    assert.equal(result.id, null);
  } else {
    // This ID is also the allowed origin of the native messaging host.
    assert.equal(result.id, "pbnclfhggfiijhlpkcjpkkachoaenabd");
  }
  await Promise.all(
    ["LICENSE", "NOTICE"].map((name) =>
      copyFile(join(app, "..", name), join(source, name)),
    ),
  );
  const found = (await collectFiles(source)).sort();
  assert.deepEqual(found, files);
  const contents = new Map(
    await Promise.all(
      found.map(async (rel) => {
        const bytes = await readFile(join(source, rel));
        assert.ok(bytes.length, rel);
        if (rel.endsWith(".js"))
          assert.doesNotMatch(
            bytes.toString(),
            /globalThis\.qa\b|browser-extension-fixture\.mjs/,
          );
        return [rel, bytes];
      }),
    ),
  );
  const manifest = JSON.parse(contents.get("manifest.json"));
  assert.equal(manifest.name, "Morphz");
  assert.equal(manifest.manifest_version, 3);
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
  assert.equal(manifest.host_permissions, undefined);
  assert.deepEqual(manifest.optional_permissions, ["cookies", "downloads"]);
  for (const p of manifest.optional_permissions)
    assert.ok(!manifest.permissions.includes(p));
  if (store) {
    assert.equal(
      Object.hasOwn(manifest, "key"),
      false,
      "Store upload manifest must omit key",
    );
    for (const size of [16, 48, 128]) {
      const iconPath = `icons/icon-${size}.png`;
      assert.equal(manifest.icons[String(size)], iconPath);
      assert.equal(manifest.action.default_icon[String(size)], iconPath);
      const meta = await sharp(contents.get(iconPath)).metadata();
      assert.equal(meta.width, size, `${iconPath} width`);
      assert.equal(meta.height, size, `${iconPath} height`);
    }
  }
  return { contents, manifest, id: result.id };
}

async function archive(staging, { contents, manifest, id }) {
  const name =
    "Morphz-Browser-" + manifest.version + (store ? "-store" : "");
  const zip = name + ".zip";
  // The web build also ships this archive. Do not depend on a system zip
  // binary, filesystem timestamps, local timezone, readdir order or umask.
  const bytes = Buffer.from(
    zipSync(
      Object.fromEntries(files.map((file) => [file, contents.get(file)])),
      {
        level: 9,
        mtime: new Date(2000, 0, 1),
      },
    ),
  );
  await writeFile(join(staging, zip), bytes);
  const pkg = await fromBufferPromise(bytes, { strictFileNames: true });
  const entries = [];
  for await (const entry of pkg.eachEntry()) {
    assert.equal(entry.fileName, files[entries.length]);
    const data = await buffer(await pkg.openReadStreamPromise(entry));
    assert.equal(entry.crc32, crc32(data));
    assert.ok(data.equals(contents.get(entry.fileName)), entry.fileName);
    entries.push({
      name: entry.fileName,
      bytes: data.length,
      sha256: sha256(data),
    });
  }
  assert.equal(entries.length, files.length);
  const report = {
    id,
    store,
    version: manifest.version,
    manifestVersion: manifest.manifest_version,
    minimumChromeVersion: manifest.minimum_chrome_version,
    permissions: manifest.permissions,
    optionalPermissions: manifest.optional_permissions,
    optionalHostPermissions: manifest.optional_host_permissions,
    archive: { name: zip, bytes: bytes.length, sha256: sha256(bytes) },
    files: entries,
  };
  const json = name + ".json",
    sums = name + ".sha256";
  const text = JSON.stringify(report, null, 2) + "\n";
  await writeFile(join(staging, json), text);
  await writeFile(
    join(staging, sums),
    report.archive.sha256 +
      "  " +
      zip +
      "\n" +
      sha256(text) +
      "  " +
      json +
      "\n",
  );
  for (const file of [zip, json, sums])
    await rename(join(staging, file), join(output, file));
  console.log(
    JSON.stringify({ output, id, store, ...report.archive, json, sums }),
  );
}

await mkdir(output, { recursive: true });
const staging = await mkdtemp(join(output, ".browser-package-"));
try {
  await archive(staging, await build(staging));
} finally {
  await rm(staging, { recursive: true, force: true });
}
