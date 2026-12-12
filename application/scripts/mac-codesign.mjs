import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const LOCAL_DEV_CERT_NAME = "Morphz Local Dev";

// A self-signed development leaf need not be a system trust root. It may
// be absent from 'security find-identity -v'. Give codesign the exact
// Keychain fingerprint and let signing fail if that key is unavailable.
function localSigningPin() {
  if (process.platform !== "darwin") return undefined;
  const file = join(
    homedir(),
    "Library/Application Support/Morphz/Development/local-codesign.sha1",
  );
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}

/**
 * Parses `security find-identity -v -p codesigning` output into display names.
 */
export function parseCodeSigningIdentities(output) {
  if (typeof output !== "string" || !output.trim()) return [];
  const names = [];
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s*\d+\)\s+[0-9A-Fa-f]{40}\s+"([^"]+)"/.exec(line);
    if (match?.[1]) {
      names.push(match[1]);
    }
  }
  return names;
}

export function listLocalCodeSigningIdentities() {
  if (process.platform !== "darwin") return [];
  try {
    const output = execFileSync(
      "/usr/bin/security",
      ["find-identity", "-v", "-p", "codesigning"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    );
    return parseCodeSigningIdentities(output);
  } catch {
    return [];
  }
}

/**
 * Resolves the macOS codesigning identity, mode, and timestamp flags.
 *
 * - A pinned local development identity takes precedence over automatic
 *   selection. An explicit identity still overrides it for distribution.
 * - Default without a pin or override: uses exact `"Morphz Local Dev"`
 *   self-signed certificate if installed in Keychain (`--timestamp=none`),
 *   otherwise ad-hoc `"-"`. Never auto-picks third-party company certs.
 * - `MORPHZ_CODESIGN_IDENTITY=auto`: prefers `Developer ID Application:` >
 *   `Apple Development:` > `"Morphz Local Dev"` > `"-"`.
 * - Explicit certificate name: uses `developer-id` (with TSA timestamp) only
 *   for `Developer ID Application:` certificates, otherwise `local-cert` with
 *   `--timestamp=none` so local self-signed certs don't fail on TSA.
 */
export function resolveMacSigningConfig({
  env = process.env,
  listIdentities = listLocalCodeSigningIdentities,
  readPin = localSigningPin,
} = {}) {
  const configured = env?.MORPHZ_CODESIGN_IDENTITY?.trim();
  if (!configured || configured.toLowerCase() === "auto") {
    const pin = readPin()?.trim();
    if (pin !== undefined) {
      if (!/^[0-9A-Fa-f]{40}$/.test(pin)) {
        throw new Error(
          "Invalid Morphz local-codesign.sha1. Expected one certificate fingerprint.",
        );
      }
      return {
        identity: pin.toUpperCase(),
        mode: "local-cert",
        timestampFlags: ["--timestamp=none"],
        source: "local-pin",
      };
    }
  }
  if (configured) {
    if (configured === "-") {
      return {
        identity: "-",
        mode: "adhoc",
        timestampFlags: ["--timestamp=none"],
        source: "env",
      };
    }
    if (configured.toLowerCase() === "auto") {
      const identities = listIdentities();
      const developerId = identities.find((name) =>
        /^Developer ID Application:/i.test(name),
      );
      if (developerId) {
        return {
          identity: developerId,
          mode: "developer-id",
          timestampFlags: [],
          source: "auto-keychain",
        };
      }
      const appleDev = identities.find((name) =>
        /^Apple Development:/i.test(name),
      );
      if (appleDev) {
        return {
          identity: appleDev,
          mode: "local-cert",
          timestampFlags: ["--timestamp=none"],
          source: "auto-keychain",
        };
      }
      if (identities.includes(LOCAL_DEV_CERT_NAME)) {
        return {
          identity: LOCAL_DEV_CERT_NAME,
          mode: "local-cert",
          timestampFlags: ["--timestamp=none"],
          source: "auto-keychain",
        };
      }
      return {
        identity: "-",
        mode: "adhoc",
        timestampFlags: ["--timestamp=none"],
        source: "auto-fallback",
      };
    }
    if (/^Developer ID Application:/i.test(configured)) {
      return {
        identity: configured,
        mode: "developer-id",
        timestampFlags: [],
        source: "env",
      };
    }
    return {
      identity: configured,
      mode: "local-cert",
      timestampFlags: ["--timestamp=none"],
      source: "env",
    };
  }

  const identities = listIdentities();
  if (identities.includes(LOCAL_DEV_CERT_NAME)) {
    return {
      identity: LOCAL_DEV_CERT_NAME,
      mode: "local-cert",
      timestampFlags: ["--timestamp=none"],
      source: "local-keychain",
    };
  }
  return {
    identity: "-",
    mode: "adhoc",
    timestampFlags: ["--timestamp=none"],
    source: "default",
  };
}

export function buildCodesignArgs({
  identity,
  identifier,
  timestampFlags = [],
  targetPath,
}) {
  return [
    "--force",
    "--sign",
    identity,
    ...(identifier ? ["--identifier", identifier] : []),
    ...timestampFlags,
    targetPath,
  ];
}
