const { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } = require("node:fs");
const { spawn } = require("node:child_process");
const { randomBytes, randomUUID } = require("node:crypto");
const { createServer } = require("node:net");
const { isAbsolute, join } = require("node:path");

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
      if (candidate && isAbsolute(candidate) && existsImpl(candidate)) {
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
  for (const key of ["PATH", "HOME", "TMPDIR", "LANG", "SystemRoot", "USERPROFILE"]) {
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
      return Boolean(body && body.started === true);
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
    let namespace;
    let runtimeHome;
    let workspace;

    if (existsSync(runtimePath)) {
      const isManagedMatch = Boolean(
        existingRuntime &&
          existingMeta &&
          existingMeta.managed === true &&
          existingMeta.version === 1 &&
          managedPort(existingRuntime.url) !== null &&
          typeof existingRuntime.token === "string" &&
          typeof existingRuntime.namespace === "string" &&
          existingMeta.lastUrl === existingRuntime.url &&
          existingMeta.namespace === existingRuntime.namespace &&
          existingMeta.token === existingRuntime.token &&
          existingMeta.runtimeHome === ownedRuntimeHome &&
          existingMeta.workspace === ownedWorkspace,
      );
      if (!isManagedMatch) {
        return { managed: false };
      }
      url = existingRuntime.url;
      port = managedPort(url);
      token = existingRuntime.token;
      namespace = existingRuntime.namespace;
      runtimeHome = ownedRuntimeHome;
      workspace = ownedWorkspace;
    } else {
      port = await pickAvailableLoopbackPort();
      url = `http://127.0.0.1:${port}`;
      token = randomBytes(32).toString("hex");
      namespace = randomUUID();
      runtimeHome = ownedRuntimeHome;
      workspace = ownedWorkspace;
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

    if (!existsSync(runtimePath)) {
      writePrivateJson(runtimePath, { url, token, namespace });
    }
    writePrivateJson(metaPath, {
      version: 1,
      managed: true,
      namespace,
      token,
      runtimeHome,
      workspace,
      lastUrl: url,
    });

    const alreadyRunning = await this._probeStatus(url, token, 350);
    return {
      managed: true,
      binaryPath,
      localDirectory,
      url,
      port,
      token,
      namespace,
      runtimeHome,
      workspace,
      configPath,
      hostToolsPath: join(localDirectory, "host-tools-desktop.json"),
      alreadyRunning,
    };
  }

  startPrepared(prepared) {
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
      if (prepared.alreadyRunning) {
        this.readyPromise = Promise.resolve(true);
        return { started: true, alreadyRunning: true };
      }

      this._stopping = false;
      const env = safeEnv(this.env, {
        MORPHZ_HOME: prepared.runtimeHome,
        MORPHZ_STORAGE_SQLITE_PATH: join(prepared.runtimeHome, "runtime.sqlite"),
        MORPHZ_DASHBOARD_TOKEN: prepared.token,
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
      child.stdout?.resume();
      child.stderr?.resume();

      const exitedEarly = new Promise((resolve) => {
        child.once("exit", () => resolve("exited"));
        child.once("error", () => resolve("error"));
      });

      this.readyPromise = (async () => {
        const deadline = Date.now() + 15000;
        while (!this._stopping && this.child === child && Date.now() < deadline) {
          if (child.exitCode !== null || child.signalCode !== null) {
            return false;
          }
          if (await this._probeStatus(prepared.url, prepared.token, 500) &&
              !this._stopping && this.child === child) {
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
  defaultToml,
};
