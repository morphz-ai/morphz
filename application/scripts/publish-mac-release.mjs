import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  buildLatestDownloadManifest,
  buildSquirrelMacFeed,
  normalizeBaseUrl,
  normalizeReleaseArch,
  releasePrefixForArch,
  sha256File,
} from "./mac-release-manifest.mjs";

const appRoot = resolve(import.meta.dirname, "..");

function argValue(prefix) {
  const hit = process.argv.find((arg) => arg.startsWith(prefix));
  return hit ? hit.slice(prefix.length).trim() : undefined;
}

const VERSION =
  argValue("--version=") ||
  process.env.MORPHZ_RELEASE_VERSION?.trim() ||
  "";
const ARCH = normalizeReleaseArch(argValue("--arch=") || process.arch);
const BUCKET =
  argValue("--bucket=") ||
  process.env.MORPHZ_RELEASE_R2_BUCKET?.trim() ||
  "morphz-releases";
const BASE_URL = normalizeBaseUrl(
  argValue("--base-url=") ||
    process.env.MORPHZ_RELEASE_BASE_URL ||
    "https://dl.morphz.ai",
);
const DRY_RUN = process.argv.includes("--dry-run");
const SKIP_HISTORY_FETCH = process.argv.includes("--skip-history-fetch");
const NOTES_ARG = argValue("--notes=");
const NOTES_FILE = argValue("--notes-file=");
const WRANGLER_BIN =
  argValue("--wrangler=") ||
  process.env.WRANGLER_BIN?.trim() ||
  "wrangler";

function resolveNotes(latestManifest) {
  if (NOTES_FILE) {
    return readFileSync(resolve(appRoot, NOTES_FILE), "utf8").trim();
  }
  if (NOTES_ARG !== undefined) return NOTES_ARG;
  if (typeof latestManifest?.notes === "string") return latestManifest.notes;
  return "";
}

function readExpectedSha256(filePath) {
  if (!existsSync(filePath)) return null;
  const line = readFileSync(filePath, "utf8").trim();
  const token = line.split(/\s+/u)[0] || "";
  return /^[a-f0-9]{64}$/iu.test(token) ? token.toLowerCase() : null;
}

function assertFileChecksum(filePath, shaPath) {
  if (!existsSync(filePath)) {
    throw new Error(`Missing release artifact: ${filePath}`);
  }
  const expected = readExpectedSha256(shaPath);
  if (!expected) {
    throw new Error(`Missing or invalid checksum file: ${shaPath}`);
  }
  return expected;
}

async function fetchPreviousFeed(feedUrl) {
  try {
    const res = await fetch(feedUrl, {
      headers: { "cache-control": "no-cache" },
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status === 404) return null;
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    return await res.json();
  } catch (err) {
    console.warn(
      `[publish] Could not fetch previous RELEASES.json from ${feedUrl}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
}

function putR2Object({ bucket, key, filePath, contentType, cacheControl }) {
  const args = [
    "r2",
    "object",
    "put",
    `${bucket}/${key}`,
    "--file",
    filePath,
    "--remote",
    "--content-type",
    contentType,
    "--cache-control",
    cacheControl,
  ];
  if (DRY_RUN) {
    console.log(`[dry-run] ${WRANGLER_BIN} ${args.join(" ")}`);
    return;
  }
  console.log(`[publish] Uploading s3://${bucket}/${key} (${contentType})...`);
  const result = spawnSync(WRANGLER_BIN, args, {
    stdio: "inherit",
    env: process.env,
  });
  if (result.status !== 0) {
    throw new Error(`wrangler upload failed for ${key} (exit=${result.status})`);
  }
}

async function main() {
  if (!VERSION) {
    throw new Error(
      "Missing --version=<semver> (e.g. --version=0.1.5 or MORPHZ_RELEASE_VERSION).",
    );
  }
  const distDir = resolve(appRoot, "dist");
  const dmgName = `Morphz-${VERSION}-${ARCH}.dmg`;
  const zipName = `Morphz-${VERSION}-${ARCH}.zip`;
  const dmgPath = join(distDir, dmgName);
  const zipPath = join(distDir, zipName);
  const dmgShaPath = `${dmgPath}.sha256`;
  const zipShaPath = `${zipPath}.sha256`;
  const localLatestPath = join(distDir, `latest-mac-${ARCH}.json`);

  const expectedDmgSha = assertFileChecksum(dmgPath, dmgShaPath);
  const expectedZipSha = assertFileChecksum(zipPath, zipShaPath);

  const [dmgMeta, zipMeta] = await Promise.all([
    sha256File(dmgPath),
    sha256File(zipPath),
  ]);
  if (dmgMeta.sha256 !== expectedDmgSha) {
    throw new Error(
      `DMG SHA-256 mismatch: expected ${expectedDmgSha}, got ${dmgMeta.sha256}`,
    );
  }
  if (zipMeta.sha256 !== expectedZipSha) {
    throw new Error(
      `ZIP SHA-256 mismatch: expected ${expectedZipSha}, got ${zipMeta.sha256}`,
    );
  }

  const localLatest = existsSync(localLatestPath)
    ? JSON.parse(readFileSync(localLatestPath, "utf8"))
    : null;
  const pubDate = localLatest?.pubDate || new Date().toISOString();
  const notes = resolveNotes(localLatest);
  const prefix = releasePrefixForArch(ARCH);
  const feedUrl = `${BASE_URL}/${prefix}/RELEASES.json`;
  const previousFeed = SKIP_HISTORY_FETCH
    ? null
    : await fetchPreviousFeed(feedUrl);

  const feed = buildSquirrelMacFeed({
    version: VERSION,
    arch: ARCH,
    baseUrl: BASE_URL,
    zipFilename: zipName,
    zipSha256: zipMeta.sha256,
    zipSize: zipMeta.size,
    pubDate,
    notes,
    previousFeed,
  });
  const latest = buildLatestDownloadManifest({
    version: VERSION,
    arch: ARCH,
    baseUrl: BASE_URL,
    dmg: { filename: dmgName, sha256: dmgMeta.sha256, size: dmgMeta.size },
    zip: { filename: zipName, sha256: zipMeta.sha256, size: zipMeta.size },
    pubDate,
    notes,
  });

  const stage = mkdtempSync(join(tmpdir(), "morphz-publish-"));
  try {
    const feedFile = join(stage, "RELEASES.json");
    const latestFile = join(stage, "latest.json");
    writeFileSync(feedFile, `${JSON.stringify(feed, null, 2)}\n`, "utf8");
    writeFileSync(latestFile, `${JSON.stringify(latest, null, 2)}\n`, "utf8");

    const immutableCache = "public, max-age=31536000, immutable";
    const manifestCache = "public, max-age=60, must-revalidate";

    // Strictly upload immutable versioned artifacts before switching manifests.
    putR2Object({
      bucket: BUCKET,
      key: `${prefix}/${dmgName}`,
      filePath: dmgPath,
      contentType: "application/x-apple-diskimage",
      cacheControl: immutableCache,
    });
    putR2Object({
      bucket: BUCKET,
      key: `${prefix}/${zipName}`,
      filePath: zipPath,
      contentType: "application/zip",
      cacheControl: immutableCache,
    });
    putR2Object({
      bucket: BUCKET,
      key: `${prefix}/${dmgName}.sha256`,
      filePath: dmgShaPath,
      contentType: "text/plain; charset=utf-8",
      cacheControl: immutableCache,
    });
    putR2Object({
      bucket: BUCKET,
      key: `${prefix}/${zipName}.sha256`,
      filePath: zipShaPath,
      contentType: "text/plain; charset=utf-8",
      cacheControl: immutableCache,
    });

    putR2Object({
      bucket: BUCKET,
      key: `${prefix}/RELEASES.json`,
      filePath: feedFile,
      contentType: "application/json; charset=utf-8",
      cacheControl: manifestCache,
    });
    putR2Object({
      bucket: BUCKET,
      key: `${prefix}/latest.json`,
      filePath: latestFile,
      contentType: "application/json; charset=utf-8",
      cacheControl: manifestCache,
    });

    console.log(
      JSON.stringify(
        {
          published: !DRY_RUN,
          version: VERSION,
          arch: ARCH,
          bucket: BUCKET,
          dmgUrl: latest.dmg?.url,
          zipUrl: latest.zip?.url,
          feedUrl,
          latestUrl: `${BASE_URL}/${prefix}/latest.json`,
          retainedReleases: feed.releases.length,
        },
        null,
        2,
      ),
    );
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

await main();
