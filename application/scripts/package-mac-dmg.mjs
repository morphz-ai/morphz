import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  applyMacBundleIdentity,
  desktopIdentity,
} from "./mac-bundle-identity.mjs";
import {
  buildCodesignArgs,
  resolveMacReleaseSigningConfig,
} from "./mac-codesign.mjs";
import {
  buildLatestDownloadManifest,
  buildSquirrelMacFeed,
  normalizeBaseUrl,
  releasePrefixForArch,
  sha256File,
} from "./mac-release-manifest.mjs";

const require = createRequire(import.meta.url);
const appRoot = fileURLToPath(new URL("../", import.meta.url));
const repoRoot = resolve(appRoot, "..");
const ENTITLEMENTS_PATH = resolve(appRoot, "apps/desktop/entitlements.mac.plist");
const signingConfig = resolveMacReleaseSigningConfig();
const SIGNING_IDENTITY = signingConfig.identity;
const SIGNING_DISPLAY_NAME = signingConfig.displayName ?? signingConfig.identity;
const SIGNING_MODE = signingConfig.mode;
const TIMESTAMP_FLAGS = signingConfig.timestampFlags;
const HARDENED_RUNTIME = signingConfig.hardenedRuntime === true;

function argValue(prefix) {
  const arg = process.argv.find((v) => v.startsWith(prefix));
  return arg ? arg.slice(prefix.length).trim() : "";
}

const NOTARIZE =
  process.argv.includes("--notarize") || process.env.MORPHZ_NOTARIZE === "1";
const NOTARY_PROFILE =
  argValue("--notary-profile=") ||
  process.env.MORPHZ_NOTARY_PROFILE?.trim() ||
  "morphz-notary";
const NOTARIZE_EXISTING = argValue("--notarize-existing=");
const CUSTOM_RUNTIME_BINARY =
  argValue("--runtime-binary=") ||
  process.env.MORPHZ_PACKAGE_RUNTIME_BINARY?.trim() ||
  "";
const SKIP_ZIP = process.argv.includes("--skip-zip");
const RELEASE_BASE_URL = normalizeBaseUrl(
  argValue("--base-url=") ||
    process.env.MORPHZ_RELEASE_BASE_URL ||
    "https://dl.morphz.ai",
);
const RELEASE_NOTES_ARG = argValue("--notes=");
const RELEASE_NOTES_FILE = argValue("--notes-file=");
const RELEASE_NOTES = RELEASE_NOTES_FILE
  ? readFileSync(resolve(appRoot, RELEASE_NOTES_FILE), "utf8").trim()
  : RELEASE_NOTES_ARG;

function resolveVersionTag() {
  const explicit = argValue("--version=");
  if (explicit) return explicit;
  const now = new Date();
  const y = String(now.getFullYear());
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  const sha = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
    cwd: repoRoot,
    encoding: "utf8",
  }).trim();
  return `${y}${m}${d}-${sha}`;
}

const VERSION = resolveVersionTag();
const PACKAGE_VERSION = /^\d+\.\d+\.\d+/.test(VERSION)
  ? VERSION
  : `0.0.0-${VERSION.replace(/[^0-9A-Za-z.-]/g, "-")}`;
const ARCH = process.arch === "arm64" ? "arm64" : process.arch;
const OUTPUT_DMG = resolve(appRoot, `dist/Morphz-${VERSION}-${ARCH}.dmg`);
const OUTPUT_ZIP = resolve(appRoot, `dist/Morphz-${VERSION}-${ARCH}.zip`);
const OUTPUT_DMG_SHA = `${OUTPUT_DMG}.sha256`;
const OUTPUT_ZIP_SHA = `${OUTPUT_ZIP}.sha256`;
const OUTPUT_FEED_JSON = resolve(appRoot, `dist/RELEASES-mac-${ARCH}.json`);
const OUTPUT_LATEST_JSON = resolve(appRoot, `dist/latest-mac-${ARCH}.json`);

function unsignedCode(signature) {
  return (
    signature.status !== 0 &&
    /code object is not signed at all/.test(signature.stderr ?? "")
  );
}

const MACH_O_MAGIC = new Set([
  "feedface",
  "cefaedfe",
  "feedfacf",
  "cffaedfe",
  "cafebabe",
  "bebafeca",
  "cafebabf",
  "bfbafeca",
]);

function isMachOFile(path) {
  const header = Buffer.alloc(4);
  const descriptor = openSync(path, "r");
  let length;
  try {
    length = readSync(descriptor, header, 0, 4, 0);
  } finally {
    closeSync(descriptor);
  }
  if (length !== 4 || !MACH_O_MAGIC.has(header.toString("hex"))) {
    return { machO: false, executable: false };
  }
  const brief = execFileSync("/usr/bin/file", ["--brief", path], {
    encoding: "utf8",
  });
  if (!/^Mach-O\b/.test(brief)) {
    return { machO: false, executable: false };
  }
  return {
    machO: true,
    executable: /\bexecutable\b/.test(brief),
  };
}

function frameworkMainBinary(framework) {
  const root = realpathSync(framework);
  const executable = execFileSync(
    "/usr/libexec/PlistBuddy",
    [
      "-c",
      "Print :CFBundleExecutable",
      join(framework, "Resources", "Info.plist"),
    ],
    { encoding: "utf8" },
  ).trim();
  const main = realpathSync(join(framework, executable));
  if (!main.startsWith(root + "/")) {
    throw new Error("Fresh framework executable escapes its copied bundle.");
  }
  return { root, main };
}

function sealFreshUnsignedFrameworkChildren(framework) {
  const { root, main } = frameworkMainBinary(framework);
  const visit = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        visit(path);
        continue;
      }
      if (!entry.isFile() || path === main) continue;
      if (!isMachOFile(path).machO) continue;
      try {
        execFileSync("/usr/bin/codesign", ["--verify", "--strict", path], {
          stdio: "pipe",
        });
      } catch (failure) {
        const signature = spawnSync(
          "/usr/bin/codesign",
          ["--display", "--verbose=4", path],
          { encoding: "utf8" },
        );
        if (!unsignedCode(signature)) throw failure;
        execFileSync(
          "/usr/bin/codesign",
          ["--sign", "-", "--timestamp=none", path],
          { stdio: "pipe" },
        );
        execFileSync("/usr/bin/codesign", ["--verify", "--strict", path], {
          stdio: "pipe",
        });
      }
    }
  };
  visit(root);
}

function signBundledFrameworks(frameworks, config) {
  if (config.identity === "-") {
    sealFreshDevelopmentFrameworks(frameworks);
    return;
  }
  for (const entry of readdirSync(frameworks, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.endsWith(".framework")) continue;
    const framework = join(frameworks, entry.name);
    const { root, main } = frameworkMainBinary(framework);
    const visit = (directory) => {
      for (const child of readdirSync(directory, { withFileTypes: true })) {
        if (child.isSymbolicLink()) continue;
        const path = join(directory, child.name);
        if (child.isDirectory()) {
          visit(path);
          continue;
        }
        if (!child.isFile() || path === main) continue;
        const machO = isMachOFile(path);
        if (!machO.machO) continue;
        execFileSync(
          "/usr/bin/codesign",
          buildCodesignArgs({
            identity: config.identity,
            timestampFlags: config.timestampFlags,
            hardenedRuntime: machO.executable && config.hardenedRuntime,
            targetPath: path,
          }),
          { stdio: "pipe" },
        );
      }
    };
    visit(root);
    execFileSync(
      "/usr/bin/codesign",
      buildCodesignArgs({
        identity: config.identity,
        timestampFlags: config.timestampFlags,
        hardenedRuntime: config.hardenedRuntime,
        targetPath: framework,
      }),
      { stdio: "pipe" },
    );
    execFileSync(
      "/usr/bin/codesign",
      ["--verify", "--deep", "--strict", framework],
      { stdio: "pipe" },
    );
  }
}

function sealFreshDevelopmentFrameworks(frameworks) {
  for (const entry of readdirSync(frameworks, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.endsWith(".framework")) continue;
    const framework = join(frameworks, entry.name);
    try {
      execFileSync(
        "/usr/bin/codesign",
        ["--verify", "--deep", "--strict", framework],
        { stdio: "pipe" },
      );
      continue;
    } catch (failure) {
      const signature = spawnSync(
        "/usr/bin/codesign",
        ["--display", "--verbose=4", framework],
        { encoding: "utf8" },
      );
      const linkerOnly =
        signature.status === 0 &&
        signature.stderr.includes("linker-signed") &&
        signature.stderr.includes("Signature=adhoc") &&
        signature.stderr.includes("Sealed Resources=none") &&
        signature.stderr.includes("TeamIdentifier=not set");
      if (!linkerOnly && !unsignedCode(signature)) throw failure;
      if (linkerOnly) {
        execFileSync(
          "/usr/bin/codesign",
          ["--verify", "--strict", "--ignore-resources", framework],
          { stdio: "pipe" },
        );
      }
      sealFreshUnsignedFrameworkChildren(framework);
      execFileSync(
        "/usr/bin/codesign",
        [
          ...(linkerOnly ? ["--force"] : []),
          "--sign",
          "-",
          "--timestamp=none",
          framework,
        ],
        { stdio: "pipe" },
      );
      execFileSync(
        "/usr/bin/codesign",
        ["--verify", "--deep", "--strict", framework],
        { stdio: "pipe" },
      );
    }
  }
}

function removeMatchingFiles(dir, predicate) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      removeMatchingFiles(full, predicate);
    } else if (entry.isFile() && predicate(entry.name)) {
      rmSync(full, { force: true });
    }
  }
}

function signNativeModules(dir, config) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      signNativeModules(full, config);
    } else if (entry.isFile()) {
      const machO = isMachOFile(full);
      const nativeExt =
        entry.name.endsWith(".node") ||
        entry.name.endsWith(".dylib") ||
        entry.name.endsWith(".so");
      if (!nativeExt && !machO.machO) continue;
      execFileSync(
        "/usr/bin/codesign",
        buildCodesignArgs({
          identity: config.identity,
          timestampFlags: config.timestampFlags,
          hardenedRuntime: machO.executable && config.hardenedRuntime,
          targetPath: full,
        }),
        { stdio: "pipe" },
      );
    }
  }
}

function buildIcns(iconSource, iconsetDir, outputIcns) {
  mkdirSync(iconsetDir, { recursive: true });
  for (const size of [16, 32, 128, 256, 512]) {
    for (const scale of [1, 2]) {
      execFileSync(
        "/usr/bin/sips",
        [
          "-z",
          String(size * scale),
          String(size * scale),
          iconSource,
          "--out",
          join(iconsetDir, `icon_${size}x${size}${scale === 2 ? "@2x" : ""}.png`),
        ],
        { stdio: "ignore" },
      );
    }
  }
  execFileSync("/usr/bin/iconutil", ["-c", "icns", iconsetDir, "-o", outputIcns]);
}

async function smokeLaunchBundle(executablePath, tempRoot) {
  const profileDir = join(tempRoot, "smoke-profile");
  const dataDir = join(tempRoot, "smoke-data");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });

  let stdout = "";
  let stderr = "";
  const child = spawn(executablePath, ["--use-mock-keychain"], {
    env: {
      ...process.env,
      MORPHZ_APP_PROFILE: profileDir,
      MORPHZ_APP_DATA_DIR: dataDir,
      MORPHZ_LOG_STARTUP_TIMING: "1",
      ELECTRON_ENABLE_LOGGING: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  const timingPattern =
    /\[startup-timing\] reason=(\S+) ms=(\d+)(?: loadMs=(\d+) renderMs=(\d+))?/;
  let verifiedManagedRuntime = null;
  let earlyExitResult = null;
  child.once("exit", (code, signal) => {
    earlyExitResult = { code, signal };
  });

  const result = await new Promise((resolvePromise) => {
    let settled = false;
    let settleDelayTimer = null;
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(maxWaitTimer);
      if (settleDelayTimer) clearTimeout(settleDelayTimer);
      resolvePromise(outcome);
    };

    const maxWaitTimer = setTimeout(() => {
      finish({ stayedAlive: true, timedOutWaitingSignal: true });
    }, 10000);

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
      if (!settleDelayTimer && timingPattern.test(stdout)) {
        settleDelayTimer = setTimeout(() => {
          finish({ stayedAlive: true, timedOutWaitingSignal: false });
        }, 400);
      }
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.once("exit", (code, signal) => {
      finish({ stayedAlive: false, code, signal });
    });
  });

  if (result.stayedAlive && !earlyExitResult) {
    const runtimeJsonPath = join(dataDir, "runtime.json");
    const managedMetaPath = join(dataDir, "managed-runtime.json");
    const deadline = Date.now() + 8000;
    let lastProbeError = "managed runtime did not become ready";
    while (Date.now() < deadline && !earlyExitResult) {
      try {
        if (existsSync(runtimeJsonPath) && existsSync(managedMetaPath)) {
          const cfg = JSON.parse(readFileSync(runtimeJsonPath, "utf8"));
          const adminToken = cfg.operatorToken || cfg.token;
          const res = await fetch(`${cfg.url}/api/admin/status`, {
            headers: { Authorization: `Bearer ${adminToken}` },
            redirect: "error",
            signal: AbortSignal.timeout(500),
          });
          if (res.ok) {
            const status = await res.json();
            if (status.started && Number(status.tool_count) >= 30) {
              verifiedManagedRuntime = {
                url: cfg.url,
                token: adminToken,
                toolCount: status.tool_count,
              };
              break;
            }
            lastProbeError = `unexpected status: ${JSON.stringify(status)}`;
          } else {
            lastProbeError = `HTTP ${res.status}`;
          }
        }
      } catch (err) {
        lastProbeError = err instanceof Error ? err.message : String(err);
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    if (!verifiedManagedRuntime) {
      throw new Error(`Managed local runtime verification failed: ${lastProbeError}`);
    }
    console.log(
      `[dmg] Managed local runtime verified: ${verifiedManagedRuntime.url} (tools=${verifiedManagedRuntime.toolCount})`,
    );
  }

  if (child.exitCode === null && child.signalCode === null) {
    child.kill("SIGTERM");
    await new Promise((done) => {
      const killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
        }
        done();
      }, 2500);
      child.once("exit", () => {
        clearTimeout(killTimer);
        done();
      });
    });
  }

  if (verifiedManagedRuntime) {
    await new Promise((r) => setTimeout(r, 800));
    let stillAlive = false;
    try {
      const res = await fetch(`${verifiedManagedRuntime.url}/api/admin/status`, {
        headers: { Authorization: `Bearer ${verifiedManagedRuntime.token}` },
        redirect: "error",
        signal: AbortSignal.timeout(300),
      });
      stillAlive = res.ok;
    } catch {
      stillAlive = false;
    }
    if (stillAlive) {
      throw new Error(
        `Managed local runtime stayed running after Morphz.app exited (${verifiedManagedRuntime.url})`,
      );
    }
  }

  if (!result.stayedAlive) {
    throw new Error(
      `Packaged app exited prematurely during smoke check (code=${result.code}, signal=${result.signal}):\n${stderr}`,
    );
  }
  if (/Cannot find module|ERR_MODULE_NOT_FOUND|Uncaught/i.test(stderr)) {
    throw new Error(`Packaged app logged fatal startup error:\n${stderr}`);
  }
  const timingMatch = timingPattern.exec(stdout);
  if (timingMatch) {
    const [, reason, totalMs, loadMs, renderMs] = timingMatch;
    const timingDetail =
      loadMs !== undefined && renderMs !== undefined
        ? `total=${totalMs}ms (load=${loadMs}ms, render=${renderMs}ms)`
        : `${totalMs}ms`;
    console.log(
      `[dmg] Fresh welcome first-frame ready: reason=${reason}, ${timingDetail}`,
    );
    if (reason !== "signal") {
      throw new Error(
        `Fresh welcome startup did not signal first frame before timeout (reason=${reason}, ${timingDetail})`,
      );
    }
  } else {
    throw new Error(
      `Missing startup-timing signal from fresh welcome smoke launch:\nstdout=${stdout}\nstderr=${stderr}`,
    );
  }
}

function ensureNotarizationPreflight(notaryProfile) {
  if (SIGNING_MODE !== "developer-id") {
    throw new Error(
      `Apple notarization requires a Developer ID Application signing identity (current mode=${SIGNING_MODE}).`,
    );
  }
  const teamIdMatch = /\(([A-Z0-9]{10})\)\s*$/.exec(SIGNING_DISPLAY_NAME);
  const teamId = teamIdMatch?.[1] ?? "H99ZCCQFQJ";
  const check = spawnSync(
    "/usr/bin/xcrun",
    ["notarytool", "history", "--keychain-profile", notaryProfile],
    { encoding: "utf8" },
  );
  if (check.status !== 0) {
    const detail = (check.stderr || check.stdout || "").trim();
    throw new Error(
      `Missing or invalid notarytool keychain profile "${notaryProfile}".\n` +
        (detail ? `${detail}\n\n` : "\n") +
        `Run once to store your App-Specific Password in Keychain:\n` +
        `  xcrun notarytool store-credentials "${notaryProfile}" --apple-id "<你的AppleID>" --team-id "${teamId}"`,
    );
  }
}

function assertDeveloperIdSignatureDetails(targetPath, label) {
  const sig = spawnSync(
    "/usr/bin/codesign",
    ["--display", "--verbose=4", targetPath],
    { encoding: "utf8" },
  );
  if (sig.status !== 0) {
    throw new Error(`Failed to inspect signature for ${label}: ${sig.stderr}`);
  }
  const out = sig.stderr;
  if (/^Signature=adhoc$/m.test(out)) {
    throw new Error(`Expected Developer ID signature for ${label}, got adhoc:\n${out}`);
  }
  for (const field of ["Runtime Version=", "TeamIdentifier=", "Timestamp="]) {
    if (!out.includes(field)) {
      throw new Error(`Signature for ${label} is missing "${field}":\n${out}`);
    }
  }
  if (/^TeamIdentifier=not set$/m.test(out)) {
    throw new Error(`Signature for ${label} has TeamIdentifier=not set:\n${out}`);
  }
}

function notarizeAndStapleDmg(dmgPath, notaryProfile) {
  console.log(
    `[dmg] Submitting ${dmgPath} to Apple notarization service (profile=${notaryProfile})...`,
  );
  execFileSync(
    "/usr/bin/xcrun",
    ["notarytool", "submit", dmgPath, "--keychain-profile", notaryProfile, "--wait"],
    { stdio: "inherit" },
  );
  console.log("[dmg] Stapling notarization ticket to DMG...");
  execFileSync("/usr/bin/xcrun", ["stapler", "staple", dmgPath], {
    stdio: "inherit",
  });
  execFileSync("/usr/bin/xcrun", ["stapler", "validate", dmgPath], {
    stdio: "inherit",
  });
  console.log("[dmg] Verifying Gatekeeper acceptance via spctl...");
  execFileSync(
    "/usr/sbin/spctl",
    ["-a", "-t", "open", "--context", "context:primary-signature", "-v", dmgPath],
    { stdio: "inherit" },
  );
}

function createBundleZip(bundlePath, zipPath) {
  rmSync(zipPath, { force: true });
  console.log(`[zip] Creating ${zipPath}...`);
  execFileSync(
    "/usr/bin/ditto",
    ["-c", "-k", "--sequesterRsrc", "--keepParent", bundlePath, zipPath],
    { stdio: "inherit" },
  );
}

function notarizeAndStapleAppZip(bundlePath, zipPath, notaryProfile) {
  createBundleZip(bundlePath, zipPath);
  console.log(
    `[zip] Submitting ${zipPath} to Apple notarization service (profile=${notaryProfile})...`,
  );
  execFileSync(
    "/usr/bin/xcrun",
    ["notarytool", "submit", zipPath, "--keychain-profile", notaryProfile, "--wait"],
    { stdio: "inherit" },
  );
  console.log("[zip] Stapling notarization ticket to Morphz.app...");
  execFileSync("/usr/bin/xcrun", ["stapler", "staple", bundlePath], {
    stdio: "inherit",
  });
  execFileSync("/usr/bin/xcrun", ["stapler", "validate", bundlePath], {
    stdio: "inherit",
  });
  console.log("[zip] Verifying Gatekeeper acceptance on Morphz.app via spctl...");
  execFileSync(
    "/usr/sbin/spctl",
    ["-a", "-t", "exec", "-vv", bundlePath],
    { stdio: "inherit" },
  );
  // Rebuild zip so the shipped Squirrel.Mac archive contains the stapled ticket.
  createBundleZip(bundlePath, zipPath);
}

async function main() {
  if (process.platform !== "darwin") {
    throw new Error("macOS DMG packaging must run on darwin.");
  }

  if (NOTARIZE || NOTARIZE_EXISTING) {
    ensureNotarizationPreflight(NOTARY_PROFILE);
  }

  if (NOTARIZE_EXISTING) {
    const existingDmg = resolve(appRoot, NOTARIZE_EXISTING);
    if (!existsSync(existingDmg)) {
      throw new Error(`DMG not found: ${existingDmg}`);
    }
    execFileSync("/usr/bin/codesign", ["--verify", "--strict", existingDmg], {
      stdio: "pipe",
    });
    notarizeAndStapleDmg(existingDmg, NOTARY_PROFILE);
    console.log(`[dmg] Notarized and verified: ${existingDmg}`);
    return;
  }

  if (HARDENED_RUNTIME && !existsSync(ENTITLEMENTS_PATH)) {
    throw new Error(`Missing entitlements plist: ${ENTITLEMENTS_PATH}`);
  }

  const serviceDist = resolve(appRoot, "dist/service");
  if (!existsSync(join(serviceDist, "apps/desktop/application-host.js"))) {
    throw new Error("Missing built dist/service; run npm run build first.");
  }

  const electronSource = dirname(dirname(dirname(require("electron"))));
  const stage = mkdtempSync(join(tmpdir(), "morphz-dmg-"));
  try {
    const dmgRoot = join(stage, "dmg-root");
    mkdirSync(dmgRoot, { recursive: true });

    const bundle = join(dmgRoot, "Morphz.app");
    const contents = join(bundle, "Contents");
    const resources = join(contents, "Resources");

    console.log("[dmg] Copying Electron.app template...");
    cpSync(electronSource, bundle, { recursive: true, verbatimSymlinks: true });
    rmSync(join(resources, "default_app.asar"), { force: true });

    console.log("[dmg] Applying Morphz macOS bundle identity...");
    const identity = applyMacBundleIdentity(bundle);
    const infoPlist = join(contents, "Info.plist");
    execFileSync("/usr/bin/plutil", [
      "-replace",
      "CFBundleShortVersionString",
      "-string",
      VERSION,
      infoPlist,
    ]);
    execFileSync("/usr/bin/plutil", [
      "-replace",
      "CFBundleVersion",
      "-string",
      VERSION,
      infoPlist,
    ]);

    console.log("[dmg] Generating morphz.icns...");
    buildIcns(
      resolve(appRoot, "apps/desktop/assets/morphz.png"),
      join(stage, "morphz.iconset"),
      join(resources, "morphz.icns"),
    );

    const binDir = join(resources, "bin");
    mkdirSync(binDir, { recursive: true });

    const linkRoot = process.env.MORPHZ_MORPHLINK_ROOT?.trim() || resolve(repoRoot, "../morphlink");
    const customRuntimePath = CUSTOM_RUNTIME_BINARY
      ? resolve(appRoot, CUSTOM_RUNTIME_BINARY)
      : null;
    const binaries = [
      {
        name: "morphz",
        root: repoRoot,
        sourcePath: customRuntimePath,
        identifier: desktopIdentity.runtimeId,
      },
      {
        name: "morphlink",
        root: linkRoot,
        sourcePath: null,
        identifier: desktopIdentity.morphlinkId,
      },
    ];
    for (const { name, root, sourcePath } of binaries) {
      const source = sourcePath ?? resolve(root, "target/release", name);
      const info = lstatSync(source, { throwIfNoEntry: false });
      if (!info?.isFile() || info.isSymbolicLink() || !(info.mode & 0o111)) {
        throw new Error(
          sourcePath
            ? `Invalid runtime binary ${source}; expected a regular executable file.`
            : `Missing ${source}. Build ${name} with cargo build --release --locked first.`,
        );
      }
      execFileSync("/usr/bin/lipo", [source, "-verify_arch", ARCH]);
      const dest = join(binDir, name);
      copyFileSync(source, dest);
      chmodSync(dest, 0o755);
    }
    const licenses = join(resources, "licenses/morphlink");
    mkdirSync(licenses, { recursive: true });
    copyFileSync(join(linkRoot, "LICENSE"), join(licenses, "LICENSE"));
    copyFileSync(join(linkRoot, "vendor/wechatbot-0.6.0/LICENSE"), join(licenses, "wechatbot.LICENSE"));

    const appDir = join(resources, "app");
    const desktopDest = join(appDir, "apps/desktop");
    mkdirSync(desktopDest, { recursive: true });
    console.log("[dmg] Copying apps/desktop runtime files...");
    cpSync(resolve(appRoot, "apps/desktop"), desktopDest, {
      recursive: true,
      filter: (src) => !src.endsWith(".ts"),
    });

    const harnessesSrc = resolve(appRoot, "harnesses");
    if (existsSync(harnessesSrc)) {
      console.log("[dmg] Copying bundled harnesses...");
      cpSync(harnessesSrc, join(appDir, "harnesses"), {
        recursive: true,
        filter: (src) => !src.endsWith(".tools.json") && !src.includes("/legacy"),
      });
    }

    console.log("[dmg] Copying dist/service (pruning maps and .d.ts)...");
    const serviceDest = join(appDir, "dist/service");
    cpSync(serviceDist, serviceDest, { recursive: true });
    removeMatchingFiles(
      serviceDest,
      (name) => name.endsWith(".d.ts") || name.endsWith(".js.map"),
    );

    const bundledAppsSrc = resolve(appRoot, "dist/bundled-apps");
    const sharingBundleSrc = join(
      bundledAppsSrc,
      "io.morphz.sharing.morphzapp.json",
    );
    if (!existsSync(sharingBundleSrc)) {
      throw new Error(
        `Missing bundled cognitive app package ${sharingBundleSrc}; run npm run build first.`,
      );
    }
    console.log("[dmg] Copying dist/bundled-apps...");
    cpSync(bundledAppsSrc, join(appDir, "dist/bundled-apps"), {
      recursive: true,
    });

    console.log("[dmg] Building clean Vite web bundle into app/dist/web...");
    const webDest = join(appDir, "dist/web");
    const viteBin = resolve(appRoot, "node_modules/.bin/vite");
    execFileSync(viteBin, ["build", "--emptyOutDir", "--outDir", webDest], {
      cwd: appRoot,
      env: { ...process.env, MORPHZ_APP_DESKTOP_BUNDLE: "1" },
      stdio: "inherit",
    });

    console.log("[dmg] Installing production Node dependencies...");
    copyFileSync(resolve(appRoot, "package.json"), join(appDir, "package.json"));
    copyFileSync(
      resolve(appRoot, "package-lock.json"),
      join(appDir, "package-lock.json"),
    );
    const npmEnv = {
      ...process.env,
      npm_config_fund: "false",
      npm_config_audit: "false",
      npm_config_update_notifier: "false",
    };
    try {
      execFileSync(
        "npm",
        ["ci", "--omit=dev", "--ignore-scripts", "--prefer-offline"],
        { cwd: appDir, env: npmEnv, stdio: "inherit" },
      );
    } catch {
      console.log("[dmg] Retrying npm ci without --prefer-offline...");
      execFileSync("npm", ["ci", "--omit=dev", "--ignore-scripts"], {
        cwd: appDir,
        env: npmEnv,
        stdio: "inherit",
      });
    }

    for (const prunePkg of [
      "onnxruntime-web",
      "lucide-react",
      "@paddleocr",
      "@techstark",
      "@tailwindcss",
      "tailwindcss",
      "@napi-rs",
      "three",
      "@xterm",
    ]) {
      rmSync(join(appDir, "node_modules", prunePkg), {
        recursive: true,
        force: true,
      });
    }
    const sharpPkg = join(appDir, "node_modules/@img/sharp-darwin-arm64");
    if (ARCH === "arm64" && !existsSync(sharpPkg)) {
      throw new Error("Missing @img/sharp-darwin-arm64 in production deps.");
    }
    rmSync(join(appDir, "package-lock.json"), { force: true });
    writeFileSync(
      join(appDir, "package.json"),
      JSON.stringify(
        {
          name: "morphz",
          productName: "Morphz",
          version: PACKAGE_VERSION,
          private: true,
          type: "module",
          main: "apps/desktop/main.cjs",
          morphzSigningMode: SIGNING_MODE,
        },
        null,
        2,
      ) + "\n",
    );

    console.log(
      `[dmg] Signing Frameworks, native binary, Helpers, and Morphz.app (mode=${SIGNING_MODE}, hardenedRuntime=${HARDENED_RUNTIME}, source=${signingConfig.source})...`,
    );
    signBundledFrameworks(join(contents, "Frameworks"), signingConfig);
    const runtimeBinTarget = join(resources, "bin", "morphz");
    for (const { name, identifier } of binaries) {
      execFileSync(
        "/usr/bin/codesign",
        buildCodesignArgs({
          identity: SIGNING_IDENTITY,
          identifier,
          timestampFlags: TIMESTAMP_FLAGS,
          hardenedRuntime: HARDENED_RUNTIME,
          targetPath: join(binDir, name),
        }),
        { stdio: "pipe" },
      );
    }
    const computerHelper = join(contents, "Helpers", "Morphz Computer Use.app");
    execFileSync(
      "/bin/bash",
      [
        join(repoRoot, "scripts/build-computer-use-macos.sh"),
        computerHelper,
        runtimeBinTarget,
      ],
      {
        env: {
          ...process.env,
          MORPHZ_CODESIGN_IDENTITY: SIGNING_IDENTITY,
          MORPHZ_CODESIGN_TIMESTAMP: HARDENED_RUNTIME ? "1" : "",
          MORPHZ_COMPUTER_ARCH: ARCH,
        },
        stdio: "inherit",
      },
    );
    execFileSync("/usr/bin/lipo", [
      join(computerHelper, "Contents/MacOS/MorphzComputer"),
      "-verify_arch",
      ARCH,
    ]);
    signNativeModules(join(appDir, "node_modules"), signingConfig);
    const appEntitlements = HARDENED_RUNTIME ? ENTITLEMENTS_PATH : null;
    for (const helper of identity.helpers) {
      const identifier = execFileSync(
        "/usr/libexec/PlistBuddy",
        [
          "-c",
          "Print :CFBundleIdentifier",
          join(helper, "Contents/Info.plist"),
        ],
        { encoding: "utf8" },
      ).trim();
      execFileSync(
        "/usr/bin/codesign",
        buildCodesignArgs({
          identity: SIGNING_IDENTITY,
          identifier,
          timestampFlags: TIMESTAMP_FLAGS,
          hardenedRuntime: HARDENED_RUNTIME,
          entitlementsPath: appEntitlements,
          targetPath: helper,
        }),
        { stdio: "pipe" },
      );
    }
    execFileSync(
      "/usr/bin/codesign",
      buildCodesignArgs({
        identity: SIGNING_IDENTITY,
        identifier: desktopIdentity.bundleId,
        timestampFlags: TIMESTAMP_FLAGS,
        hardenedRuntime: HARDENED_RUNTIME,
        entitlementsPath: appEntitlements,
        targetPath: bundle,
      }),
      { stdio: "pipe" },
    );
    execFileSync(
      "/usr/bin/codesign",
      ["--verify", "--deep", "--strict", "--verbose=2", bundle],
      { stdio: "pipe" },
    );
    if (SIGNING_MODE === "developer-id") {
      assertDeveloperIdSignatureDetails(bundle, "Morphz.app");
      assertDeveloperIdSignatureDetails(join(binDir, "morphz"), "bin/morphz");
      assertDeveloperIdSignatureDetails(join(binDir, "morphlink"), "bin/morphlink");
      assertDeveloperIdSignatureDetails(computerHelper, "Helpers/Morphz Computer Use.app");
      assertDeveloperIdSignatureDetails(
        join(
          contents,
          "Frameworks/Electron Framework.framework/Versions/A/Helpers/chrome_crashpad_handler",
        ),
        "chrome_crashpad_handler",
      );
    }
    for (const { name, identifier } of binaries) {
      const target = join(binDir, name);
      execFileSync("/usr/bin/codesign", ["--verify", "--strict", target]);
      const sig = spawnSync("/usr/bin/codesign", ["--display", "--verbose=2", target], { encoding: "utf8" });
      if (sig.status !== 0 || !sig.stderr.split("\n").includes(`Identifier=${identifier}`)) {
        throw new Error(`Bundled ${name} signature missing expected identifier ${identifier}:\n${sig.stderr}`);
      }
    }
    execFileSync(join(binDir, "morphlink"), ["gateway", "--help"], { stdio: "pipe" });
    console.log("[dmg] Verified bundled MorphLink gateway.");

    if (existsSync(join(resources, "bin", "morphz-edge"))) {
      throw new Error("Unexpected duplicate morphz-edge binary inside Morphz.app/Contents/Resources/bin/");
    }
    execFileSync(runtimeBinTarget, ["edge", "lock-status", "--help"], {
      stdio: "pipe",
    });
    const probeCred = join(stage, "missing-edge-cred.json");
    const lockJsonOut = execFileSync(
      runtimeBinTarget,
      ["edge", "--credential-file", probeCred, "lock-status", "--json"],
      { encoding: "utf8" },
    );
    const lockStatus = JSON.parse(lockJsonOut);
    if (lockStatus.paired !== false) {
      throw new Error(`Unexpected morphz edge lock-status JSON: ${lockJsonOut}`);
    }
    console.log("[dmg] Verified single bundled morphz binary handles edge lock-status.");

    console.log("[dmg] Running isolated standalone launch smoke check...");
    await smokeLaunchBundle(identity.executable, stage);

    mkdirSync(dirname(OUTPUT_DMG), { recursive: true });
    let zipMeta = null;
    if (!SKIP_ZIP) {
      if (NOTARIZE) {
        notarizeAndStapleAppZip(bundle, OUTPUT_ZIP, NOTARY_PROFILE);
      } else {
        createBundleZip(bundle, OUTPUT_ZIP);
      }
      zipMeta = await sha256File(OUTPUT_ZIP);
      writeFileSync(
        OUTPUT_ZIP_SHA,
        `${zipMeta.sha256}  Morphz-${VERSION}-${ARCH}.zip\n`,
        "utf8",
      );
      console.log(`[zip] Ready: ${OUTPUT_ZIP}`);
    }

    symlinkSync("/Applications", join(dmgRoot, "Applications"));
    rmSync(join(stage, "morphz.iconset"), { recursive: true, force: true });
    rmSync(join(stage, "smoke-profile"), { recursive: true, force: true });
    rmSync(join(stage, "smoke-data"), { recursive: true, force: true });

    console.log(`[dmg] Creating ${OUTPUT_DMG}...`);
    execFileSync(
      "/usr/bin/hdiutil",
      [
        "create",
        "-volname",
        "Morphz",
        "-srcfolder",
        dmgRoot,
        "-ov",
        "-format",
        "UDZO",
        OUTPUT_DMG,
      ],
      { stdio: "inherit" },
    );
    console.log("[dmg] Verifying DMG checksum...");
    execFileSync("/usr/bin/hdiutil", ["verify", OUTPUT_DMG], {
      stdio: "inherit",
    });
    if (SIGNING_IDENTITY !== "-") {
      console.log("[dmg] Signing DMG disk image...");
      execFileSync(
        "/usr/bin/codesign",
        buildCodesignArgs({
          identity: SIGNING_IDENTITY,
          timestampFlags: TIMESTAMP_FLAGS,
          targetPath: OUTPUT_DMG,
        }),
        { stdio: "pipe" },
      );
      execFileSync("/usr/bin/codesign", ["--verify", "--strict", OUTPUT_DMG], {
        stdio: "pipe",
      });
    }
    if (NOTARIZE) {
      notarizeAndStapleDmg(OUTPUT_DMG, NOTARY_PROFILE);
    } else if (SIGNING_MODE === "developer-id") {
      console.log(
        `[dmg] Signed with Developer ID + Hardened Runtime + Timestamp. To notarize & staple:\n` +
          `  node scripts/package-mac-dmg.mjs --notarize-existing=${OUTPUT_DMG}`,
      );
    }
    const dmgMeta = await sha256File(OUTPUT_DMG);
    writeFileSync(
      OUTPUT_DMG_SHA,
      `${dmgMeta.sha256}  Morphz-${VERSION}-${ARCH}.dmg\n`,
      "utf8",
    );
    const pubDate = new Date().toISOString();
    if (zipMeta) {
      const feed = buildSquirrelMacFeed({
        version: VERSION,
        arch: ARCH,
        baseUrl: RELEASE_BASE_URL,
        zipFilename: `Morphz-${VERSION}-${ARCH}.zip`,
        zipSha256: zipMeta.sha256,
        zipSize: zipMeta.size,
        pubDate,
        notes: RELEASE_NOTES,
      });
      writeFileSync(OUTPUT_FEED_JSON, `${JSON.stringify(feed, null, 2)}\n`, "utf8");
    }
    const latestManifest = buildLatestDownloadManifest({
      version: VERSION,
      arch: ARCH,
      baseUrl: RELEASE_BASE_URL,
      dmg: {
        filename: `Morphz-${VERSION}-${ARCH}.dmg`,
        sha256: dmgMeta.sha256,
        size: dmgMeta.size,
      },
      zip: zipMeta
        ? {
            filename: `Morphz-${VERSION}-${ARCH}.zip`,
            sha256: zipMeta.sha256,
            size: zipMeta.size,
          }
        : null,
      pubDate,
      notes: RELEASE_NOTES,
    });
    writeFileSync(
      OUTPUT_LATEST_JSON,
      `${JSON.stringify(latestManifest, null, 2)}\n`,
      "utf8",
    );
    console.log(
      `[dmg] Ready: ${OUTPUT_DMG} (manifest prefix=${releasePrefixForArch(ARCH)})`,
    );
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

await main();
