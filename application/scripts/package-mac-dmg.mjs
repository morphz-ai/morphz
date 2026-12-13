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
  resolveMacSigningConfig,
} from "./mac-codesign.mjs";

const require = createRequire(import.meta.url);
const appRoot = fileURLToPath(new URL("../", import.meta.url));
const repoRoot = resolve(appRoot, "..");
const signingConfig = resolveMacSigningConfig();
const SIGNING_IDENTITY = signingConfig.identity;
const SIGNING_MODE = signingConfig.mode;
const TIMESTAMP_FLAGS = signingConfig.timestampFlags;

function resolveVersionTag() {
  const arg = process.argv.find((v) => v.startsWith("--version="));
  const explicit = arg ? arg.slice("--version=".length).trim() : "";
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

function unsignedCode(signature) {
  return (
    signature.status !== 0 &&
    /code object is not signed at all/.test(signature.stderr ?? "")
  );
}

function sealFreshUnsignedFrameworkChildren(framework) {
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
  const magic = new Set([
    "feedface",
    "cefaedfe",
    "feedfacf",
    "cffaedfe",
    "cafebabe",
    "bebafeca",
    "cafebabf",
    "bfbafeca",
  ]);
  const visit = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        visit(path);
        continue;
      }
      if (!entry.isFile() || path === main) continue;
      const header = Buffer.alloc(4);
      const descriptor = openSync(path, "r");
      let length;
      try {
        length = readSync(descriptor, header, 0, 4, 0);
      } finally {
        closeSync(descriptor);
      }
      if (length !== 4 || !magic.has(header.toString("hex"))) continue;
      if (
        !/^Mach-O\b/.test(
          execFileSync("/usr/bin/file", ["--brief", path], {
            encoding: "utf8",
          }),
        )
      ) {
        continue;
      }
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

function signNativeModules(
  dir,
  identity = "-",
  timestampFlags = ["--timestamp=none"],
) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      signNativeModules(full, identity, timestampFlags);
    } else if (
      entry.isFile() &&
      (entry.name.endsWith(".node") || entry.name.endsWith(".dylib"))
    ) {
      execFileSync(
        "/usr/bin/codesign",
        buildCodesignArgs({
          identity,
          timestampFlags,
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
  const child = spawn(executablePath, [], {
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

async function main() {
  if (process.platform !== "darwin") {
    throw new Error("macOS DMG packaging must run on darwin.");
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
    const binaries = [
      { name: "morphz", root: repoRoot, identifier: desktopIdentity.runtimeId },
      { name: "morphlink", root: linkRoot, identifier: desktopIdentity.morphlinkId },
    ];
    for (const { name, root } of binaries) {
      const source = resolve(root, "target/release", name);
      if (!lstatSync(source, { throwIfNoEntry: false })?.isFile()) {
        throw new Error(`Missing ${source}. Build ${name} with cargo build --release --locked first.`);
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

    console.log("[dmg] Copying dist/service (pruning maps and .d.ts)...");
    const serviceDest = join(appDir, "dist/service");
    cpSync(serviceDist, serviceDest, { recursive: true });
    removeMatchingFiles(
      serviceDest,
      (name) => name.endsWith(".d.ts") || name.endsWith(".js.map"),
    );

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
      `[dmg] Signing Frameworks, native binary, Helpers, and Morphz.app (mode=${SIGNING_MODE}, source=${signingConfig.source})...`,
    );
    sealFreshDevelopmentFrameworks(join(contents, "Frameworks"));
    const runtimeBinTarget = join(resources, "bin", "morphz");
    for (const { name, identifier } of binaries) {
      execFileSync(
        "/usr/bin/codesign",
        buildCodesignArgs({
          identity: SIGNING_IDENTITY,
          identifier,
          timestampFlags: TIMESTAMP_FLAGS,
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
    signNativeModules(join(appDir, "node_modules"), SIGNING_IDENTITY, TIMESTAMP_FLAGS);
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
        targetPath: bundle,
      }),
      { stdio: "pipe" },
    );
    execFileSync(
      "/usr/bin/codesign",
      ["--verify", "--deep", "--strict", bundle],
      { stdio: "pipe" },
    );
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

    symlinkSync("/Applications", join(dmgRoot, "Applications"));
    rmSync(join(stage, "morphz.iconset"), { recursive: true, force: true });
    rmSync(join(stage, "smoke-profile"), { recursive: true, force: true });
    rmSync(join(stage, "smoke-data"), { recursive: true, force: true });

    mkdirSync(dirname(OUTPUT_DMG), { recursive: true });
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
    console.log(`[dmg] Ready: ${OUTPUT_DMG}`);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

await main();
