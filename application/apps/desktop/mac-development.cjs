const { execFileSync } = require("node:child_process");
const { readFileSync } = require("node:fs");
const { homedir } = require("node:os");
const { join } = require("node:path");

const runtimeId = "ai.morphz.runtime";

function developmentRuntimePath(repoRoot) {
  return join(repoRoot, ".morphz", "desktop-runtime", "morphz");
}

// A local development leaf need not be a system trust root. Match the
// exact certificate, not the display name returned by the Keychain.
function localSigningPin() {
  if (process.platform !== "darwin") return undefined;
  const file = join(
    homedir(),
    "Library/Application Support/Morphz/Development/local-codesign.sha1",
  );
  try {
    return readFileSync(file, "utf8").trim();
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}

function verifyPinnedSignature(path, identifier, pin = localSigningPin()) {
  if (!/^[0-9A-Fa-f]{40}$/.test(pin ?? "")) {
    throw new Error("Missing or invalid Morphz local-codesign.sha1");
  }
  execFileSync(
    "/usr/bin/codesign",
    [
      "--verify",
      "--strict",
      `-R=identifier "${identifier}" and certificate leaf = H"${pin}"`,
      path,
    ],
    { timeout: 10000, stdio: "pipe" },
  );
}

module.exports = {
  developmentRuntimePath,
  localSigningPin,
  runtimeId,
  verifyPinnedSignature,
};
