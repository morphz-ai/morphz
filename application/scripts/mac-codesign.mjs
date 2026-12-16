import { execFileSync } from "node:child_process";
import development from "../apps/desktop/mac-development.cjs";

const { localSigningPin } = development;

export const LOCAL_DEV_CERT_NAME = "Morphz Local Dev";

/**
 * Parses `security find-identity -v -p codesigning` output into `{ sha1, name }` entries.
 */
export function parseCodeSigningIdentityEntries(output) {
  if (typeof output !== "string" || !output.trim()) return [];
  const entries = [];
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s*\d+\)\s+([0-9A-Fa-f]{40})\s+"([^"]+)"/.exec(line);
    if (match?.[1] && match?.[2]) {
      entries.push({ sha1: match[1].toUpperCase(), name: match[2] });
    }
  }
  return entries;
}

/**
 * Parses `security find-identity -v -p codesigning` output into display names.
 */
export function parseCodeSigningIdentities(output) {
  return parseCodeSigningIdentityEntries(output).map((entry) => entry.name);
}

export function listLocalCodeSigningIdentityEntries() {
  if (process.platform !== "darwin") return [];
  try {
    const output = execFileSync(
      "/usr/bin/security",
      ["find-identity", "-v", "-p", "codesigning"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    );
    return parseCodeSigningIdentityEntries(output);
  } catch {
    return [];
  }
}

export function listLocalCodeSigningIdentities() {
  return listLocalCodeSigningIdentityEntries().map((entry) => entry.name);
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

/**
 * Resolves release signing metadata on top of `resolveMacSigningConfig()`,
 * detecting Developer ID certificates even when selected via `local-codesign.sha1`.
 */
export function resolveMacReleaseSigningConfig({
  env = process.env,
  listIdentityEntries = listLocalCodeSigningIdentityEntries,
  readPin = localSigningPin,
} = {}) {
  let cachedEntries = null;
  const getEntries = () => {
    if (cachedEntries === null) {
      cachedEntries = listIdentityEntries();
    }
    return cachedEntries;
  };
  const base = resolveMacSigningConfig({
    env,
    listIdentities: () => getEntries().map((entry) => entry.name),
    readPin,
  });
  if (base.source === "local-pin") {
    const matched = getEntries().find(
      (entry) => entry.sha1.toUpperCase() === base.identity.toUpperCase(),
    );
    if (matched && /^Developer ID Application:/i.test(matched.name)) {
      return {
        identity: base.identity,
        displayName: matched.name,
        mode: "developer-id",
        timestampFlags: ["--timestamp"],
        hardenedRuntime: true,
        source: "local-pin-developer-id",
      };
    }
  }
  if (base.mode === "developer-id") {
    return {
      ...base,
      displayName: base.identity,
      timestampFlags: ["--timestamp"],
      hardenedRuntime: true,
    };
  }
  return {
    ...base,
    displayName: base.identity,
    hardenedRuntime: false,
  };
}

export function buildCodesignArgs({
  identity,
  identifier,
  timestampFlags = [],
  hardenedRuntime = false,
  entitlementsPath = null,
  targetPath,
}) {
  const normalizedEntitlements =
    typeof entitlementsPath === "string" && entitlementsPath.trim()
      ? entitlementsPath
      : null;
  return [
    "--force",
    "--sign",
    identity,
    ...(identifier ? ["--identifier", identifier] : []),
    ...(hardenedRuntime ? ["--options", "runtime"] : []),
    ...(normalizedEntitlements ? ["--entitlements", normalizedEntitlements] : []),
    ...timestampFlags,
    targetPath,
  ];
}
