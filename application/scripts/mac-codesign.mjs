import { execFileSync } from "node:child_process";

export const LOCAL_DEV_CERT_NAME = "Morphz Local Dev";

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
 * - Default (no `MORPHZ_CODESIGN_IDENTITY`): uses exact `"Morphz Local Dev"`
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
} = {}) {
  const configured = env?.MORPHZ_CODESIGN_IDENTITY?.trim();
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
