import { execFileSync, spawnSync } from "node:child_process";
import {
  constants,
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import development from "../apps/desktop/mac-development.cjs";
import { buildCodesignArgs, resolveMacSigningConfig } from "./mac-codesign.mjs";
import { repositoryRoot } from "./runtime-path.mjs";

const { developmentRuntimePath, runtimeId, verifyPinnedSignature } =
  development;

// Only the explicit installer can sign a fresh Cargo build. Never re-sign
// a foreign distribution or sign anything during Desktop startup.
function signCargoBuild(staged, release, config) {
  execFileSync("/usr/bin/codesign", ["--verify", "--strict", staged]);
  const display = spawnSync(
    "/usr/bin/codesign",
    ["--display", "--verbose", staged],
    { encoding: "utf8" },
  );
  if (display.status !== 0) throw new Error("Cannot inspect Cargo signature");
  const details = display.stderr;
  const cargoId = /^Identifier=(morphz-[a-f0-9]{16})$/m.exec(details)?.[1];
  if (!cargoId || !/^Signature=adhoc$/m.test(details)) {
    throw new Error("Expected the local Cargo release build of morphz");
  }
  const artifact = join(release, "deps", cargoId);
  if (!lstatSync(artifact).isFile()) throw new Error("Invalid Cargo artifact");
  execFileSync("/usr/bin/cmp", ["-s", staged, artifact]);
  execFileSync(
    "/usr/bin/codesign",
    buildCodesignArgs({
      ...config,
      identifier: runtimeId,
      targetPath: staged,
    }),
  );
}

export function installDesktopRuntime({
  root = repositoryRoot,
  home = homedir(),
  config = resolveMacSigningConfig(),
  verify = verifyPinnedSignature,
  sign = signCargoBuild,
} = {}) {
  if (config.source !== "local-pin") {
    throw new Error("Expected a pinned Morphz development signing identity");
  }
  const helper = join(home, "Applications", "Morphz Computer Use.app");
  verify(helper, "ai.morphz.computer-use", config.identity);
  const release = join(root, "target", "release");
  const source = join(release, "morphz");
  const info = lstatSync(source);
  if (!info.isFile() || !(info.mode & 0o111)) {
    throw new Error("Expected an executable target/release/morphz");
  }
  const destination = developmentRuntimePath(root);
  const directory = dirname(destination);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (!lstatSync(directory).isDirectory())
    throw new Error("Invalid installation directory");
  const staging = mkdtempSync(join(directory, ".install-"));
  const staged = join(staging, "morphz");
  try {
    copyFileSync(source, staged, constants.COPYFILE_FICLONE);
    try {
      verify(staged, runtimeId, config.identity);
    } catch {
      sign(staged, release, config);
      verify(staged, runtimeId, config.identity);
    }
    renameSync(staged, destination);
    return destination;
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  if (process.platform !== "darwin") throw new Error("macOS required");
  console.log("Installed signed Desktop Runtime:", installDesktopRuntime());
}
