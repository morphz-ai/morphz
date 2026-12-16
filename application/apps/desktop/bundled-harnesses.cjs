const { existsSync, lstatSync, readdirSync, readFileSync } = require("node:fs");
const { join, resolve } = require("node:path");

function parseManifestRef(source) {
  const idMatch = /\(\s*id\s+([^\s()]+)\s*\)/.exec(source);
  const versionMatch = /\(\s*version\s+"([^"]+)"\s*\)/.exec(source);
  if (!idMatch || !versionMatch) return null;
  return { id: idMatch[1], version: versionMatch[1] };
}

function defaultHarnessesDir() {
  return resolve(__dirname, "..", "..", "harnesses");
}

function defaultBundledSkillsDir() {
  return resolve(__dirname, "..", "..", "harnesses", "skills", "coding");
}

function listBundledHarnesses(harnessesDir = defaultHarnessesDir()) {
  if (!harnessesDir || !existsSync(harnessesDir)) return [];
  const entries = readdirSync(harnessesDir).sort();
  const bundles = [];
  for (const name of entries) {
    if (!name.endsWith(".hns")) continue;
    const fullPath = join(harnessesDir, name);
    const stat = lstatSync(fullPath, { throwIfNoEntry: false });
    if (!stat || !stat.isFile() || stat.isSymbolicLink()) continue;
    const source = readFileSync(fullPath, "utf8");
    const manifest = parseManifestRef(source);
    if (!manifest) continue;
    bundles.push({
      filename: name,
      id: manifest.id,
      version: manifest.version,
      source,
    });
  }
  return bundles;
}

async function installBundledHarnesses({
  url,
  operatorToken,
  harnessesDir = defaultHarnessesDir(),
  fetchImpl = globalThis.fetch,
  logger = console,
}) {
  if (!url || !operatorToken || typeof fetchImpl !== "function") {
    return { installed: [], skipped: [], failed: [] };
  }
  const bundles = listBundledHarnesses(harnessesDir);
  if (!bundles.length) {
    return { installed: [], skipped: [], failed: [] };
  }

  const base = url.replace(/\/+$/, "");
  const headers = {
    Authorization: `Bearer ${operatorToken}`,
    "Content-Type": "application/json",
  };

  const existingKeys = new Set();
  try {
    const listRes = await fetchImpl(`${base}/api/admin/harnesses`, {
      method: "GET",
      headers: { Authorization: `Bearer ${operatorToken}` },
      signal: AbortSignal.timeout(4000),
    });
    if (listRes.ok) {
      const payload = await listRes.json();
      const lists = [
        ...(Array.isArray(payload?.harnesses) ? payload.harnesses : []),
        ...(Array.isArray(payload?.retained_harnesses)
          ? payload.retained_harnesses
          : []),
      ];
      for (const item of lists) {
        if (item && typeof item.id === "string" && typeof item.version === "string") {
          existingKeys.add(`${item.id}@${item.version}`);
        }
      }
    }
  } catch (error) {
    logger?.warn?.(
      "[bundled-harnesses] Failed to list installed harnesses:",
      error instanceof Error ? error.message : String(error),
    );
  }

  const installed = [];
  const skipped = [];
  const failed = [];

  for (const bundle of bundles) {
    const key = `${bundle.id}@${bundle.version}`;
    if (existingKeys.has(key)) {
      skipped.push(key);
      continue;
    }
    try {
      const res = await fetchImpl(`${base}/api/admin/harnesses`, {
        method: "POST",
        headers,
        body: JSON.stringify({ source: bundle.source }),
        signal: AbortSignal.timeout(6000),
      });
      if (res.ok) {
        installed.push(key);
        existingKeys.add(key);
      } else {
        const msg = await res.text().catch(() => `HTTP ${res.status}`);
        failed.push({ key, status: res.status, message: msg });
        logger?.warn?.(
          `[bundled-harnesses] Failed to install ${key}: HTTP ${res.status} ${msg}`,
        );
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      failed.push({ key, status: 0, message: msg });
      logger?.warn?.(`[bundled-harnesses] Error installing ${key}: ${msg}`);
    }
  }

  return { installed, skipped, failed };
}

module.exports = {
  parseManifestRef,
  defaultHarnessesDir,
  defaultBundledSkillsDir,
  listBundledHarnesses,
  installBundledHarnesses,
};
