const { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } = require("node:fs");
const { spawn } = require("node:child_process");
const { randomBytes, randomUUID } = require("node:crypto");
const { createServer } = require("node:net");
const { isAbsolute, join, basename, dirname } = require("node:path");
const {
  developmentRuntimePath,
  runtimeId,
  verifyPinnedSignature,
} = require("./mac-development.cjs");
const {
  defaultBundledSkillsDir,
  installBundledHarnesses,
} = require("./bundled-harnesses.cjs");

const PREFERRED_PORT_START = 48190;
const PREFERRED_PORT_END = 48210;

function runtimeBinaryName(platform = process.platform) {
  return platform === "win32" ? "morphz.exe" : "morphz";
}

function isRegularExecutableFile(filePath, platform = process.platform) {
  if (!filePath || !isAbsolute(filePath)) return false;
  const info = lstatSync(filePath, { throwIfNoEntry: false });
  if (!info || !info.isFile() || info.isSymbolicLink()) return false;
  if (platform === "win32") return true;
  return (info.mode & 0o111) !== 0;
}

function devRuntimeBinaryCandidates(
  repoRoot,
  platform = process.platform,
  verify = verifyPinnedSignature,
) {
  if (!repoRoot || !isAbsolute(repoRoot)) return [];
  // The macOS dev installer opts this checkout into a signed runtime.
  // An ordinary cargo build must never change which executable is trusted.
  if (platform === "darwin") {
    const installed = developmentRuntimePath(repoRoot);
    try {
      const info = lstatSync(installed, { throwIfNoEntry: false });
      if (info) {
        if (!info.isFile() || !(info.mode & 0o111)) {
          throw new Error("Expected a regular executable");
        }
        verify(installed, runtimeId);
        return [installed];
      }
    } catch (error) {
      console.warn(
        "Invalid development Runtime. Run npm run desktop:install-runtime:mac.",
        error.message,
      );
      return [];
    }
  }
  const binName = runtimeBinaryName(platform);
  const candidates = [
    { path: join(repoRoot, "target", "release", binName), priority: 0 },
    { path: join(repoRoot, "target", "debug", binName), priority: 1 },
  ];
  const valid = [];
  for (const item of candidates) {
    if (!isRegularExecutableFile(item.path, platform)) continue;
    const info = lstatSync(item.path, { throwIfNoEntry: false });
    if (!info) continue;
    valid.push({ ...item, mtimeMs: info.mtimeMs });
  }
  valid.sort((a, b) => b.mtimeMs - a.mtimeMs || a.priority - b.priority);
  return valid.map((item) => item.path);
}

function isAllowedManagedLayout(localDirectory, candidateHome, candidateWorkspace) {
  const ownedRuntimeHome = join(localDirectory, "managed-runtime");
  const ownedWorkspace = join(localDirectory, "workspace");
  if (candidateHome === ownedRuntimeHome && candidateWorkspace === ownedWorkspace) {
    return true;
  }
  if (basename(localDirectory) === "center") {
    const parentDir = dirname(localDirectory);
    return (
      candidateHome === join(parentDir, "runtime") &&
      candidateWorkspace === join(parentDir, "workspace")
    );
  }
  return false;
}

function resolveRuntimeBinary(options = {}) {
  const env = options.env ?? process.env;
  if (env.MORPHZ_APP_DISABLE_MANAGED_RUNTIME === "1") {
    return null;
  }
  const platform = options.platform ?? process.platform;
  const existsImpl = options.existsSync ?? existsSync;
  const explicit = env.MORPHZ_APP_RUNTIME_BINARY ?? env.MORPHZWORK_RUNTIME_BINARY;
  if (explicit) {
    return isAbsolute(explicit) && existsImpl(explicit) ? explicit : null;
  }
  const resourcesPath = options.resourcesPath ?? process.resourcesPath ?? null;
  if (resourcesPath && isAbsolute(resourcesPath)) {
    const bundled = join(resourcesPath, "bin", runtimeBinaryName(platform));
    if (existsImpl(bundled) && (options.existsSync || isRegularExecutableFile(bundled, platform))) {
      return bundled;
    }
  }
  if (Array.isArray(options.binaryCandidates)) {
    for (const candidate of options.binaryCandidates) {
      if (
        candidate &&
        isAbsolute(candidate) &&
        existsImpl(candidate) &&
        (options.existsSync || isRegularExecutableFile(candidate, platform))
      ) {
        return candidate;
      }
    }
  }
  return null;
}

function canListenPort(port) {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.unref?.();
    probe.once("error", () => resolve(null));
    probe.listen(port, "127.0.0.1", () => {
      const addr = probe.address();
      const boundPort = addr && typeof addr !== "string" ? addr.port : null;
      probe.close(() => resolve(boundPort));
    });
  });
}

async function pickAvailableLoopbackPort() {
  for (let port = PREFERRED_PORT_START; port <= PREFERRED_PORT_END; port += 1) {
    const bound = await canListenPort(port);
    if (bound) return bound;
  }
  const fallback = await canListenPort(0);
  if (!fallback) {
    throw new Error("无法为内置本地智能体分配本机空闲端口。");
  }
  return fallback;
}

function readJsonObject(filePath) {
  if (!existsSync(filePath)) return null;
  const info = lstatSync(filePath);
  if (
    !info.isFile() ||
    info.isSymbolicLink() ||
    info.size > 16 * 1024 ||
    (process.platform !== "win32" && ((info.mode & 0o077) || info.uid !== process.getuid()))
  ) {
    return null;
  }
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed
      : null;
  } catch {
    return null;
  }
}

function writePrivateJson(filePath, value) {
  const temp = `${filePath}.${randomUUID()}.tmp`;
  writeFileSync(temp, JSON.stringify(value), { mode: 0o600, flag: "wx" });
  renameSync(temp, filePath);
}

function managedPort(rawUrl) {
  if (typeof rawUrl !== "string" || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(rawUrl))
    return null;
  const port = Number(rawUrl.slice(rawUrl.lastIndexOf(":") + 1));
  return port <= 65535 ? port : null;
}

function safeEnv(baseEnv, extra) {
  const clean = {};
  for (const key of [
    "PATH",
    "HOME",
    "TMPDIR",
    "LANG",
    "LC_ALL",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "no_proxy",
    "MORPHZ_HTTP_PROXY_MODE",
    "MORPHZ_WEB_READ_PROXY_MODE",
    "MORPHZ_PROVIDER_PROXY_MODE",
    "MORPHZ_OAUTH_PROXY_MODE",
    "MORPHZ_COORDINATION_PROXY_MODE",
    "SystemRoot",
    "USERPROFILE",
    "MORPHZ_COMPUTER_ICE_SERVERS",
  ]) {
    if (baseEnv[key] !== undefined) clean[key] = baseEnv[key];
  }
  return { ...clean, ...extra };
}

function defaultToml(workspace) {
  const artifactsDir = join(workspace, "artifacts");
  return (
    `[orchestrator]\n` +
    `response_annotations = "on"\n\n` +
    `[permissions]\n` +
    `workspace_root = ${JSON.stringify(workspace)}\n\n` +
    `[background_task]\n` +
    `artifact_dir = ${JSON.stringify(artifactsDir)}\n`
  );
}

class ManagedRuntimeManager {
  constructor(options = {}) {
    this.resourcesPath = options.resourcesPath ?? process.resourcesPath ?? null;
    this.env = options.env ?? process.env;
    this.platform = options.platform ?? process.platform;
    this.spawnImpl = options.spawn ?? spawn;
    this.fetchImpl = options.fetch ?? fetch;
    this.binaryCandidates = options.binaryCandidates;
    this.existsSyncImpl = options.existsSync;

    this.child = null;
    this.activeDirectory = null;
    this.readyPromise = null;
    this.lastStderr = "";
    this.lastExit = null;
    this._stopping = false;
    this._opQueue = Promise.resolve();
  }

  _enqueue(fn) {
    const run = this._opQueue.then(fn, fn);
    this._opQueue = run.catch(() => {});
    return run;
  }

  async _probeStatus(url, token, timeoutMs = 400) {
    try {
      const res = await this.fetchImpl(`${url}/api/admin/status`, {
        headers: { Authorization: `Bearer ${token}` },
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) return false;
      const body = await res.json();
      return Boolean(
        body &&
          body.started === true &&
          (body.identity_mode === "trusted-gateway" ||
            body.identity_mode === "trusted_gateway"),
      );
    } catch {
      return false;
    }
  }

  async prepare(localDirectory) {
    if (!localDirectory || !isAbsolute(localDirectory)) {
      return { managed: false };
    }
    const binaryPath = resolveRuntimeBinary({
      resourcesPath: this.resourcesPath,
      env: this.env,
      platform: this.platform,
      binaryCandidates: this.binaryCandidates,
      existsSync: this.existsSyncImpl,
    });
    if (!binaryPath) {
      return { managed: false };
    }

    const runtimePath = join(localDirectory, "runtime.json");
    const metaPath = join(localDirectory, "managed-runtime.json");
    const existingRuntime = readJsonObject(runtimePath);
    const existingMeta = readJsonObject(metaPath);
    const ownedRuntimeHome = join(localDirectory, "managed-runtime");
    const ownedWorkspace = join(localDirectory, "workspace");

    let url;
    let port;
    let token;
    let operatorToken;
    let namespace;
    let runtimeHome;
    let workspace;
    let writeRuntimeConfig = false;

    if (existsSync(runtimePath)) {
      const allowedLayout = Boolean(
        existingMeta &&
          isAllowedManagedLayout(
            localDirectory,
            existingMeta.runtimeHome,
            existingMeta.workspace,
          ),
      );
      const isManagedV2Match = Boolean(
        existingRuntime &&
          existingMeta &&
          allowedLayout &&
          existingMeta.managed === true &&
          existingMeta.version === 2 &&
          managedPort(existingRuntime.url) !== null &&
          existingRuntime.identityMode === "trusted_gateway" &&
          typeof existingRuntime.token === "string" &&
          typeof existingRuntime.operatorToken === "string" &&
          existingRuntime.token !== existingRuntime.operatorToken &&
          typeof existingRuntime.namespace === "string" &&
          existingMeta.lastUrl === existingRuntime.url &&
          existingMeta.namespace === existingRuntime.namespace &&
          existingMeta.token === existingRuntime.token &&
          existingMeta.operatorToken === existingRuntime.operatorToken,
      );
      const isManagedV1Upgrade = Boolean(
        !isManagedV2Match &&
          existingRuntime &&
          existingMeta &&
          allowedLayout &&
          existingMeta.managed === true &&
          existingMeta.version === 1 &&
          managedPort(existingRuntime.url) !== null &&
          (!existingRuntime.identityMode ||
            existingRuntime.identityMode === "trusted_gateway") &&
          typeof existingRuntime.token === "string" &&
          typeof existingRuntime.namespace === "string" &&
          existingMeta.lastUrl === existingRuntime.url &&
          existingMeta.namespace === existingRuntime.namespace &&
          existingMeta.token === existingRuntime.token,
      );
      if (!isManagedV2Match && !isManagedV1Upgrade) {
        return { managed: false };
      }
      url = existingRuntime.url;
      port = managedPort(url);
      namespace = existingRuntime.namespace;
      runtimeHome = existingMeta.runtimeHome;
      workspace = existingMeta.workspace;
      if (isManagedV2Match) {
        token = existingRuntime.token;
        operatorToken = existingRuntime.operatorToken;
      } else {
        operatorToken =
          typeof existingRuntime.operatorToken === "string" &&
          existingRuntime.operatorToken.length > 0
            ? existingRuntime.operatorToken
            : existingRuntime.token;
        token =
          existingRuntime.identityMode === "trusted_gateway" &&
          existingRuntime.token !== operatorToken
            ? existingRuntime.token
            : randomBytes(32).toString("hex");
        while (token === operatorToken) {
          token = randomBytes(32).toString("hex");
        }
        writeRuntimeConfig = true;
      }
    } else {
      port = await pickAvailableLoopbackPort();
      url = `http://127.0.0.1:${port}`;
      token = randomBytes(32).toString("hex");
      operatorToken = randomBytes(32).toString("hex");
      while (operatorToken === token) {
        operatorToken = randomBytes(32).toString("hex");
      }
      namespace = randomUUID();
      runtimeHome = ownedRuntimeHome;
      workspace = ownedWorkspace;
      writeRuntimeConfig = true;
    }

    for (const dir of [
      localDirectory,
      runtimeHome,
      workspace,
      join(workspace, "artifacts"),
    ]) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    }

    const configPath = join(runtimeHome, "morphz.toml");
    if (!existsSync(configPath)) {
      writeFileSync(configPath, defaultToml(workspace), {
        mode: 0o600,
        flag: "wx",
      });
    }

    if (writeRuntimeConfig) {
      writePrivateJson(runtimePath, {
        url,
        token,
        operatorToken,
        namespace,
        identityMode: "trusted_gateway",
      });
    }
    writePrivateJson(metaPath, {
      version: 2,
      managed: true,
      namespace,
      token,
      operatorToken,
      identityMode: "trusted_gateway",
      runtimeHome,
      workspace,
      lastUrl: url,
    });

    const alreadyRunning = await this._probeStatus(url, operatorToken, 350);
    return {
      managed: true,
      binaryPath,
      localDirectory,
      url,
      port,
      token,
      operatorToken,
      namespace,
      runtimeHome,
      workspace,
      configPath,
      hostToolsPath: join(localDirectory, "host-tools-desktop.json"),
      alreadyRunning,
    };
  }

  startPrepared(prepared, personalNamespace) {
    return this._enqueue(async () => {
      if (!prepared || !prepared.managed) {
        return { started: false };
      }
      if (this.child && this.child.exitCode === null && this.child.signalCode === null) {
        if (this.activeDirectory !== prepared.localDirectory)
          throw new Error("当前内置智能体仍由另一个本地工作区持有。");
        // Duplicate activation joins the already-owned process. An older
        // readiness observation cannot replace the current child's lifecycle.
        return { started: true, alreadyRunning: true };
      }
      this.activeDirectory = prepared.localDirectory;
      if (
        prepared.alreadyRunning &&
        (await this._probeStatus(prepared.url, prepared.operatorToken, 350))
      ) {
        this.readyPromise = installBundledHarnesses({
          url: prepared.url,
          operatorToken: prepared.operatorToken,
        }).then(() => true, () => true);
        return { started: true, alreadyRunning: true };
      }

      const bundledSkillsDir = defaultBundledSkillsDir();
      this._stopping = false;
      const env = safeEnv(this.env, {
        MORPHZ_HOME: prepared.runtimeHome,
        MORPHZ_STORAGE_SQLITE_PATH: join(prepared.runtimeHome, "runtime.sqlite"),
        MORPHZ_DASHBOARD_TOKEN: prepared.operatorToken,
        MORPHZ_API_TOKEN: prepared.token,
        MORPHZ_SERVER_IDENTITY_MODE: "trusted-gateway",
        MORPHZ_SERVER_IDENTITY_PROVIDER_ID: "morphz-host",
        MORPHZ_SERVER_IDENTITY_SERVICE_TOKEN_ENV: "MORPHZ_API_TOKEN",
        // Only the embedded personal host can attest this namespace. Never
        // inherit it from the shell or derive it from a channel or message.
        ...(personalNamespace && personalNamespace === prepared.namespace
          ? { MORPHZ_PERSONAL_WORKSPACE_NAMESPACE: personalNamespace }
          : {}),
        ...(existsSync(bundledSkillsDir)
          ? { MORPHZ_BUNDLED_SKILLS_DIR: bundledSkillsDir }
          : {}),
        ...(existsSync(prepared.hostToolsPath)
          ? { MORPHZ_HOST_TOOLS_FILE: prepared.hostToolsPath }
          : {}),
      });

      const child = this.spawnImpl(
        prepared.binaryPath,
        [
          "serve",
          "--bind",
          `127.0.0.1:${prepared.port}`,
          "--cwd",
          prepared.workspace,
          "--config-file",
          prepared.configPath,
          "--log-level",
          "warn",
        ],
        {
          cwd: prepared.workspace,
          env,
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      this.child = child;
      this.lastStderr = "";
      this.lastExit = null;
      child.stdout?.resume();
      if (typeof child.stderr?.on === "function") {
        child.stderr.on("data", (chunk) => {
          const next = this.lastStderr + String(chunk);
          this.lastStderr = next.length > 4096 ? next.slice(-4096) : next;
        });
        child.stderr.resume?.();
      } else {
        child.stderr?.resume();
      }

      const exitedEarly = new Promise((resolve) => {
        child.once("exit", (code, signal) => {
          if (this.child === child) {
            this.lastExit = { code: code ?? null, signal: signal ?? null };
            if (!this._stopping && ((code !== null && code !== 0) || signal)) {
              const summary = this.lastStderr.trim();
              console.error(
                `Managed Runtime exited unexpectedly (code=${code ?? "null"}, signal=${signal ?? "null"})${summary ? `: ${summary}` : ""}`,
              );
            }
          }
          resolve("exited");
        });
        child.once("error", (error) => {
          if (this.child === child && !this._stopping) {
            console.error(
              `Managed Runtime failed to spawn: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
          resolve("error");
        });
      });

      this.readyPromise = (async () => {
        const deadline = Date.now() + 15000;
        while (!this._stopping && this.child === child && Date.now() < deadline) {
          if (child.exitCode !== null || child.signalCode !== null) {
            return false;
          }
          if (await this._probeStatus(prepared.url, prepared.operatorToken, 500) &&
              !this._stopping && this.child === child) {
            await installBundledHarnesses({
              url: prepared.url,
              operatorToken: prepared.operatorToken,
            }).catch(() => {});
            return true;
          }
          const wake = await Promise.race([
            new Promise((r) => setTimeout(r, 90)),
            exitedEarly,
          ]);
          if (wake === "exited" || wake === "error") return false;
        }
        return false;
      })();

      return { started: true, alreadyRunning: false };
    });
  }

  async whenReady({ timeoutMs = 5000 } = {}) {
    const pending = this.readyPromise;
    if (!pending) return false;
    let timer;
    try {
      return await Promise.race([
        pending,
        new Promise((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); }),
      ]);
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  stop() {
    return this._enqueue(async () => {
      this._stopping = true;
      const proc = this.child;
      this.child = null;
      this.readyPromise = null;
      this.activeDirectory = null;
      if (!proc || proc.exitCode !== null || proc.signalCode !== null) {
        return;
      }
      await new Promise((resolve) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(forceTimer);
          clearTimeout(giveUpTimer);
          resolve();
        };
        const forceTimer = setTimeout(() => {
          if (proc.exitCode === null && proc.signalCode === null) {
            try {
              proc.kill("SIGKILL");
            } catch {}
          }
        }, 2500);
        const giveUpTimer = setTimeout(finish, 3200);
        proc.once("exit", finish);
        try {
          proc.kill("SIGTERM");
        } catch {
          finish();
        }
      });
    });
  }

  shutdown() {
    return this.stop();
  }
}

module.exports = {
  ManagedRuntimeManager,
  resolveRuntimeBinary,
  devRuntimeBinaryCandidates,
  safeEnv,
  defaultToml,
};
