import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";

export function normalizeBaseUrl(rawBaseUrl = "https://dl.morphz.ai") {
  const clean = String(rawBaseUrl || "https://dl.morphz.ai")
    .trim()
    .replace(/\/+$/u, "");
  let parsed;
  try {
    parsed = new URL(clean);
  } catch {
    throw new Error(`Invalid release base URL: ${rawBaseUrl}`);
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`Release base URL must use HTTPS: ${clean}`);
  }
  return clean;
}

export async function sha256File(filePath) {
  const hash = createHash("sha256");
  const stream = createReadStream(filePath);
  for await (const chunk of stream) {
    hash.update(chunk);
  }
  const info = await stat(filePath);
  return {
    sha256: hash.digest("hex"),
    size: info.size,
  };
}

export function normalizeReleaseArch(arch = process.arch) {
  return arch === "x64" ? "x64" : "arm64";
}

export function releasePrefixForArch(arch = process.arch) {
  return `desktop/mac/${normalizeReleaseArch(arch)}`;
}

export function buildSquirrelMacFeed({
  version,
  arch = process.arch,
  baseUrl = "https://dl.morphz.ai",
  zipFilename,
  zipSha256,
  zipSize,
  pubDate = new Date().toISOString(),
  notes = "",
  previousFeed = null,
  maxReleases = 10,
}) {
  if (!version || typeof version !== "string") {
    throw new Error("Release version is required for Squirrel.Mac feed.");
  }
  if (!zipFilename || typeof zipFilename !== "string") {
    throw new Error("Zip filename is required for Squirrel.Mac feed.");
  }
  const cleanBase = normalizeBaseUrl(baseUrl);
  const prefix = releasePrefixForArch(arch);
  const cleanNotes = String(notes || "").trim();
  const nextEntry = {
    version,
    updateTo: {
      version,
      pub_date: pubDate,
      notes: cleanNotes,
      name: `v${version}`,
      url: `${cleanBase}/${prefix}/${encodeURIComponent(zipFilename)}`,
      ...(zipSha256 ? { sha256: zipSha256.toLowerCase() } : {}),
      ...(Number.isFinite(zipSize) && zipSize > 0 ? { size: zipSize } : {}),
    },
  };

  const merged = [nextEntry];
  const seen = new Set([version]);
  const prevList = Array.isArray(previousFeed?.releases)
    ? previousFeed.releases
    : [];
  for (const item of prevList) {
    const v = typeof item?.version === "string" ? item.version : "";
    if (!v || seen.has(v)) continue;
    if (!item?.updateTo || typeof item.updateTo.url !== "string") continue;
    seen.add(v);
    merged.push(item);
    if (merged.length >= maxReleases) break;
  }

  return {
    currentRelease: version,
    releases: merged,
  };
}

export function buildLatestDownloadManifest({
  version,
  arch = process.arch,
  baseUrl = "https://dl.morphz.ai",
  dmg,
  zip,
  pubDate = new Date().toISOString(),
  notes = "",
}) {
  const cleanBase = normalizeBaseUrl(baseUrl);
  const normalizedArch = normalizeReleaseArch(arch);
  const prefix = releasePrefixForArch(normalizedArch);
  const manifest = {
    version,
    platform: "darwin",
    arch: normalizedArch,
    pubDate,
    notes: String(notes || "").trim(),
    dmg: dmg
      ? {
          filename: dmg.filename,
          url: `${cleanBase}/${prefix}/${encodeURIComponent(dmg.filename)}`,
          sha256: dmg.sha256.toLowerCase(),
          size: dmg.size,
        }
      : null,
    zip: zip
      ? {
          filename: zip.filename,
          url: `${cleanBase}/${prefix}/${encodeURIComponent(zip.filename)}`,
          sha256: zip.sha256.toLowerCase(),
          size: zip.size,
        }
      : null,
  };
  return manifest;
}
