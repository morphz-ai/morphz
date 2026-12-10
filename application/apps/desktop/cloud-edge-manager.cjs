const {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} = require("node:fs");
const { execFile, spawn } = require("node:child_process");
const { createHash, randomUUID } = require("node:crypto");
const { homedir, hostname } = require("node:os");
const { basename, dirname, isAbsolute, join } = require("node:path");
const { promisify } = require("node:util");

const execFileAsync = promisify(execFile);

function edgeBinaryName() {
  return process.platform === "win32" ? "morphz-edge.exe" : "morphz-edge";
}

function runtimeBinaryName() {
  return process.platform === "win32" ? "morphz.exe" : "morphz";
}

function edgePlatformTarget() {
  if (process.platform === "darwin" && process.arch === "arm64") return "darwin-arm64";
  if (process.platform === "darwin" && process.arch === "x64") return "darwin-x64";
  if (process.platform === "linux" && process.arch === "x64") return "linux-x64";
  if (process.platform === "linux" && process.arch === "arm64") return "linux-arm64";
  if (process.platform === "win32" && process.arch === "x64") return "win32-x64";
  return null;
}

function normalizeServerUrl(value) {
  return String(value ?? "").trim().replace(/\/+$/u, "");
}

function defaultTargetDisplayName() {
  const host = hostname().trim();
  return host || "Morphz Desktop";
}

function defaultDelay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function defaultKillProcess(pid, signal) {
  process.kill(pid, signal);
}

class CloudEdgeManager {
  constructor(options) {
    this.session = options.session;
    this.spawnImpl = options.spawn ?? spawn;
    this.execFileImpl = options.execFileAsync ?? execFileAsync;
    this.rawFetchImpl = options.rawFetch ?? fetch;
    this.fetchImpl = options.fetch ?? this.rawFetchImpl;
    this.homeDir = options.homeDir ?? homedir();
    this.resourcesPath = options.resourcesPath ?? process.resourcesPath ?? null;
    this.env = options.env ?? process.env;
    this.delayImpl = options.delay ?? defaultDelay;
    this.killProcess = options.killProcess ?? defaultKillProcess;
    this.onStateChanged = options.onStateChanged ?? (() => {});
    this.dialog = options.dialog ?? null;
    this.extraBinaryCandidates = Array.isArray(options.binaryCandidates)
      ? options.binaryCandidates
      : null;
    this.restartBackoffBaseMs =
      typeof options.restartBackoffBaseMs === "number" &&
      options.restartBackoffBaseMs >= 0
        ? options.restartBackoffBaseMs
        : 2000;

    const cfg = this.session.getEdgeConfig();
    this.edgeState = {
      enabled: cfg.enabled,
      state: "off",
      nodeId: null,
      targetId: null,
      workspaceDir: cfg.workspaceDir,
      lockWorkspace: cfg.lockWorkspace,
      credentialPath: cfg.credentialPath,
      binaryPath: null,
      holderPid: null,
      holderOwner: null,
      holderWorkspace: null,
      error: null,
    };

    this.managedChild = null;
    this.stoppingChild = null;
    this._stoppedChildren = new WeakSet();
    this._cancelPendingReadiness = null;
    this._restartTimer = null;
    this._restartAttempts = 0;
    this._disposed = false;
    this.opQueue = Promise.resolve();
  }

  _clearRestartTimer() {
    if (this._restartTimer) {
      clearTimeout(this._restartTimer);
      this._restartTimer = null;
    }
  }

  getEdgeState() {
    const cfg = this.session.getEdgeConfig();
    return {
      ...this.edgeState,
      enabled: cfg.enabled,
      workspaceDir: cfg.workspaceDir,
      lockWorkspace: cfg.lockWorkspace,
      credentialPath:
        this.edgeState.state === "off"
          ? cfg.credentialPath
          : (this.edgeState.credentialPath ?? cfg.credentialPath),
    };
  }

  _isActiveAccount(accountId = null) {
    if (typeof accountId !== "string" || !accountId) return true;
    return accountId === this.session.getActiveAccountId();
  }

  isConnectedLocal() {
    return (
      this.edgeState.state === "managed_online" ||
      this.edgeState.state === "attached_external"
    );
  }

  _updateEdgeState(patch) {
    this.edgeState = {
      ...this.edgeState,
      ...patch,
    };
    const snapshot = this.getEdgeState();
    try {
      this.onStateChanged(snapshot);
    } catch {}
    return snapshot;
  }

  _enqueue(task) {
    const run = this.opQueue.then(task, task);
    this.opQueue = run.catch(() => {});
    return run;
  }

  _edgeDir() {
    return join(this.homeDir, ".morphz", "edge");
  }

  _edgeArgs(edgeBin, subArgs) {
    const base = basename(String(edgeBin || "")).toLowerCase();
    if (base === "morphz" || base === "morphz.exe") {
      return ["edge", ...subArgs];
    }
    return [...subArgs];
  }

  _candidateBinaries() {
    if (this.extraBinaryCandidates) return this.extraBinaryCandidates;
    const binName = edgeBinaryName();
    const runtimeName = runtimeBinaryName();
    const explicit = [
      this.env.MORPHZ_EDGE_BIN || null,
      this.env.MORPHZ_APP_RUNTIME_BINARY || null,
      this.resourcesPath ? join(this.resourcesPath, "bin", runtimeName) : null,
      this.resourcesPath ? join(this.resourcesPath, "bin", binName) : null,
    ].filter(Boolean);

    const buildCandidates = [
      join(__dirname, "../../../target/release", runtimeName),
      join(__dirname, "../../../target/release", binName),
      join(__dirname, "../../../target/debug", runtimeName),
      join(__dirname, "../../../target/debug", binName),
      join(__dirname, "../../../morphz/target/release", runtimeName),
      join(__dirname, "../../../morphz/target/release", binName),
      join(__dirname, "../../../morphz/target/debug", runtimeName),
      join(__dirname, "../../../morphz/target/debug", binName),
    ]
      .map((candidate, index) => {
        try {
          const info = lstatSync(candidate, { throwIfNoEntry: false });
          if (info && info.isFile() && !info.isSymbolicLink()) {
            return { candidate, mtimeMs: info.mtimeMs, index };
          }
        } catch {}
        return null;
      })
      .filter(Boolean)
      .sort((a, b) => (b.mtimeMs !== a.mtimeMs ? b.mtimeMs - a.mtimeMs : a.index - b.index))
      .map((entry) => entry.candidate);

    return [
      ...explicit,
      ...buildCandidates,
      join(this.homeDir, ".local", "bin", runtimeName),
      join(this.homeDir, ".local", "bin", binName),
    ];
  }

  async _supportsLockStatus(candidate) {
    try {
      await this.execFileImpl(candidate, this._edgeArgs(candidate, ["lock-status", "--help"]), {
        timeout: 3000,
      });
      return true;
    } catch (error) {
      const text = `${error?.stderr ?? ""}\n${error?.message ?? ""}`;
      if (/(?:unrecognized|unknown|invalid)\s+subcommand/iu.test(text)) {
        return false;
      }
      return false;
    }
  }

  async resolveBinary() {
    for (const candidate of this._candidateBinaries()) {
      try {
        const info = lstatSync(candidate, { throwIfNoEntry: false });
        if (!info || !info.isFile() || info.isSymbolicLink()) continue;
        if (!(await this._supportsLockStatus(candidate))) continue;
        this._updateEdgeState({ binaryPath: candidate });
        return candidate;
      } catch {}
    }

    const target = edgePlatformTarget();
    if (!target) {
      throw new Error(`当前系统平台（${process.platform}/${process.arch}）暂不支持自动下载 morphz-edge。`);
    }
    const binName = edgeBinaryName();
    const { cloudApiOrigin } = this.session.getState();
    const baseUrl = `${cloudApiOrigin}/edge/releases/${target}/${binName}`;
    const destDir = join(this.homeDir, ".local", "bin");
    const destPath = join(destDir, binName);
    this._updateEdgeState({ state: "downloading", error: null });

    const [binRes, shaRes] = await Promise.all([
      this.rawFetchImpl(baseUrl, { redirect: "follow" }),
      this.rawFetchImpl(`${baseUrl}.sha256`, { redirect: "follow" }),
    ]);
    if (!binRes.ok || !shaRes.ok) {
      throw new Error(
        `自动下载 morphz-edge 失败（HTTP ${binRes.status}/${shaRes.status}）。`,
      );
    }
    const bytes = Buffer.from(await binRes.arrayBuffer());
    const shaText = await shaRes.text();
    const expectedSha = /^([a-f0-9]{64})/i.exec(shaText.trim())?.[1]?.toLowerCase();
    if (!expectedSha) {
      throw new Error("morphz-edge 校验文件格式无效。");
    }
    const actualSha = createHash("sha256").update(bytes).digest("hex").toLowerCase();
    if (actualSha !== expectedSha) {
      throw new Error("morphz-edge 下载校验失败（SHA-256 不匹配）。");
    }

    mkdirSync(destDir, { recursive: true, mode: 0o755 });
    const tempPath = `${destPath}.${randomUUID()}`;
    writeFileSync(tempPath, bytes, { mode: 0o755, flag: "wx" });
    chmodSync(tempPath, 0o755);
    renameSync(tempPath, destPath);

    if (process.platform === "darwin") {
      try {
        await this.execFileImpl("xattr", ["-d", "com.apple.quarantine", destPath], {
          timeout: 3000,
        });
      } catch {}
    }

    this._updateEdgeState({ binaryPath: destPath });
    return destPath;
  }

  _readValidCredential(filePath) {
    if (!filePath || !isAbsolute(filePath)) return null;
    try {
      const info = lstatSync(filePath, { throwIfNoEntry: false });
      if (!info || !info.isFile() || info.isSymbolicLink() || info.size > 64 * 1024) {
        return null;
      }
      const parsed = JSON.parse(readFileSync(filePath, "utf8"));
      if (
        !parsed ||
        typeof parsed !== "object" ||
        typeof parsed.node_id !== "string" ||
        !parsed.node_id ||
        typeof parsed.server_url !== "string" ||
        !parsed.server_url ||
        typeof parsed.device_private_key_pkcs8 !== "string" ||
        !parsed.device_private_key_pkcs8
      ) {
        return null;
      }
      return {
        nodeId: parsed.node_id,
        serverUrl: normalizeServerUrl(parsed.server_url),
      };
    } catch {
      return null;
    }
  }

  _updateCredentialServerUrl(filePath, nextServerUrl) {
    const raw = readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") {
      throw new Error("无效的本机节点凭据文件。");
    }
    parsed.server_url = nextServerUrl;
    const tempPath = `${filePath}.${randomUUID()}`;
    writeFileSync(tempPath, `${JSON.stringify(parsed, null, 2)}\n`, {
      mode: 0o600,
      flag: "wx",
    });
    chmodSync(tempPath, 0o600);
    renameSync(tempPath, filePath);
  }

  _scopedCredentialPath(workspaceOrigin, workspaceAgentId) {
    const hash = createHash("sha256")
      .update(`${workspaceOrigin}|${workspaceAgentId}`)
      .digest("hex")
      .slice(0, 12);
    return join(this._edgeDir(), `desktop-${hash}.json`);
  }

  _listCandidateCredentialFiles(savedCredPath, defaultCredPath, scopedCredPath) {
    const seen = new Set();
    const candidates = [];
    const push = (p) => {
      if (p && !seen.has(p)) {
        seen.add(p);
        candidates.push(p);
      }
    };
    push(savedCredPath);
    push(defaultCredPath);
    push(scopedCredPath);
    const edgeDir = this._edgeDir();
    try {
      const entries = readdirSync(edgeDir).filter((name) => name.endsWith(".json")).sort();
      for (const name of entries) {
        push(join(edgeDir, name));
      }
    } catch {}
    return candidates;
  }

  async resolveCredential(edgeBin, accountId = null) {
    const state = this.session.getState();
    const targetId =
      typeof accountId === "string" && accountId
        ? accountId
        : this.session.getActiveAccountId();
    const edgeCfg = this.session.getEdgeConfig(targetId);
    const workspaceOrigin = state.workspaceOrigin;
    const workspaceAgentId =
      this.session.getAccount(targetId)?.workspaceAgentId ?? "default";
    const authedFetch = this.session.createAuthedFetch(this.fetchImpl, targetId);

    const defaultCredPath = join(this._edgeDir(), "credentials.json");
    const scopedCredPath = this._scopedCredentialPath(workspaceOrigin, workspaceAgentId);
    const candidates = this._listCandidateCredentialFiles(
      edgeCfg.credentialPath,
      defaultCredPath,
      scopedCredPath,
    );
    const candidateNodeIds = new Set();
    for (const candidatePath of candidates) {
      const parsed = this._readValidCredential(candidatePath);
      if (parsed?.nodeId) {
        candidateNodeIds.add(parsed.nodeId);
      }
    }

    const MAX_CREDENTIAL_LOOKUP_PAGES = 5;
    let serverUrl = "";
    let sandboxNodeId = null;
    const activeNodeIds = new Set();
    let nextCursor = "";
    let matchedLocal = false;

    for (let page = 0; page < MAX_CREDENTIAL_LOOKUP_PAGES; page += 1) {
      const url = nextCursor
        ? `${workspaceOrigin}/api/cloud/edge/nodes?limit=50&active_only=true&cursor=${encodeURIComponent(nextCursor)}`
        : `${workspaceOrigin}/api/cloud/edge/nodes?limit=50&active_only=true`;
      const nodesRes = await authedFetch(url, {
        method: "GET",
        credentials: "omit",
        redirect: "error",
      });
      if (!nodesRes.ok) {
        const payload = await nodesRes.json().catch(() => ({}));
        throw new Error(
          payload?.error?.message || `读取云端执行节点列表失败（HTTP ${nodesRes.status}）`,
        );
      }
      const nodesData = await nodesRes.json();
      if (page === 0) {
        serverUrl = normalizeServerUrl(nodesData.serverUrl);
        sandboxNodeId = nodesData.sandboxNodeId ? String(nodesData.sandboxNodeId) : null;
      }
      for (const node of Array.isArray(nodesData.nodes) ? nodesData.nodes : []) {
        if (node && !node.revoked_at && node.status !== "revoked") {
          activeNodeIds.add(String(node.id));
        }
      }
      matchedLocal = [...candidateNodeIds].some(
        (id) => id !== sandboxNodeId && activeNodeIds.has(id),
      );
      nextCursor =
        typeof nodesData.nextCursor === "string" && nodesData.nextCursor.trim()
          ? nodesData.nextCursor.trim()
          : "";
      if (candidateNodeIds.size === 0 || matchedLocal || !nextCursor) {
        break;
      }
    }

    if (candidateNodeIds.size > 0 && !matchedLocal && nextCursor) {
      throw new Error(
        "当前工作空间活跃节点超过分页查询上限，未能确认本机凭据状态，请先清理多余节点后重试。",
      );
    }

    for (const candidatePath of candidates) {
      const parsed = this._readValidCredential(candidatePath);
      if (!parsed) continue;
      if (sandboxNodeId && parsed.nodeId === sandboxNodeId) {
        continue;
      }
      if (
        parsed.serverUrl === serverUrl &&
        activeNodeIds.has(parsed.nodeId)
      ) {
        if (edgeCfg.credentialPath !== candidatePath) {
          this.session.updateEdgeConfig({ credentialPath: candidatePath }, this.getEdgeState());
        }
        return {
          credentialPath: candidatePath,
          nodeId: parsed.nodeId,
          serverUrl,
        };
      }
    }

    // Reuse an active non-sandbox node whose server_url only drifted after a gateway domain change.
    for (const candidatePath of candidates) {
      const parsed = this._readValidCredential(candidatePath);
      if (!parsed) continue;
      if (!activeNodeIds.has(parsed.nodeId)) continue;
      if (sandboxNodeId && parsed.nodeId === sandboxNodeId) {
        continue;
      }
      const lockStatus = await this.inspectLockStatus(edgeBin, candidatePath).catch(() => null);
      if (!lockStatus?.running && serverUrl && parsed.serverUrl !== serverUrl) {
        this._updateCredentialServerUrl(candidatePath, serverUrl);
      }
      if (edgeCfg.credentialPath !== candidatePath) {
        this.session.updateEdgeConfig({ credentialPath: candidatePath }, this.getEdgeState());
      }
      return {
        credentialPath: candidatePath,
        nodeId: parsed.nodeId,
        serverUrl: !lockStatus?.running && serverUrl ? serverUrl : parsed.serverUrl,
      };
    }

    // Never overwrite a valid credentials.json belonging to another server/account.
    const defaultExists = existsSync(defaultCredPath);
    const destPath = defaultExists ? scopedCredPath : defaultCredPath;
    mkdirSync(dirname(destPath), { recursive: true, mode: 0o700 });

    this._updateEdgeState({ state: "pairing", error: null });
    const pairRes = await authedFetch(
      `${workspaceOrigin}/api/cloud/edge-pairing`,
      { method: "POST", credentials: "omit", redirect: "error" },
    );
    if (!pairRes.ok) {
      const payload = await pairRes.json().catch(() => ({}));
      throw new Error(
        payload?.error?.message || `创建云端配对码失败（HTTP ${pairRes.status}）`,
      );
    }
    const pairing = await pairRes.json();
    if (!pairing?.code || !pairing?.serverUrl) {
      throw new Error("云端配对接口返回数据不完整。");
    }

    await this.execFileImpl(
      edgeBin,
      this._edgeArgs(edgeBin, [
        "--credential-file",
        destPath,
        "pair",
        "--server-url",
        String(pairing.serverUrl),
        "--pairing-code",
        String(pairing.code),
        "--node-name",
        hostname() || "Morphz Desktop",
      ]),
      { timeout: 15000 },
    );

    const created = this._readValidCredential(destPath);
    if (!created) {
      throw new Error("本机节点配对完成，但未生成有效的凭据文件。");
    }
    this.session.updateEdgeConfig({ credentialPath: destPath }, this.getEdgeState());
    return {
      credentialPath: destPath,
      nodeId: created.nodeId,
      serverUrl: created.serverUrl,
    };
  }

  async inspectLockStatus(edgeBin, credPath) {
    const { stdout } = await this.execFileImpl(
      edgeBin,
      this._edgeArgs(edgeBin, ["--credential-file", credPath, "lock-status", "--json"]),
      { timeout: 5000 },
    );
    return JSON.parse(String(stdout || "{}"));
  }

  async _stopManagedChild() {
    this._cancelPendingReadiness?.();
    this._clearRestartTimer();
    const child = this.managedChild;
    if (!child) return;
    this._stoppedChildren.add(child);
    this.stoppingChild = child;
    this.managedChild = null;
    await new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        clearTimeout(giveUpTimer);
        if (this.stoppingChild === child) this.stoppingChild = null;
        resolve();
      };
      child.once?.("exit", done);
      child.once?.("close", done);
      try {
        child.kill("SIGTERM");
      } catch {
        done();
        return;
      }
      const killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {}
      }, 3000);
      killTimer.unref?.();
      const giveUpTimer = setTimeout(done, 4500);
      giveUpTimer.unref?.();
    });
  }

  async stopManaged() {
    this._cancelPendingReadiness?.();
    this._clearRestartTimer();
    this._restartAttempts = 0;
    return this._enqueue(async () => {
      await this._stopManagedChild();
      const cfg = this.session.getEdgeConfig();
      if (this.edgeState.state !== "attached_external") {
        this._updateEdgeState({
          enabled: cfg.enabled,
          state: "off",
          holderPid: null,
          holderOwner: null,
          holderWorkspace: null,
          error: null,
        });
      }
      return this.getEdgeState();
    });
  }

  async stopForAccountSwitch() {
    this._cancelPendingReadiness?.();
    this._clearRestartTimer();
    this._restartAttempts = 0;
    return this._enqueue(async () => {
      await this._stopManagedChild();
      const cfg = this.session.getEdgeConfig();
      return this._updateEdgeState({
        enabled: cfg.enabled,
        state: "off",
        nodeId: null,
        targetId: null,
        workspaceDir: cfg.workspaceDir,
        lockWorkspace: cfg.lockWorkspace,
        credentialPath: null,
        holderPid: null,
        holderOwner: null,
        holderWorkspace: null,
        error: null,
      });
    });
  }

  _handleRevokedCredential(credPath, revokedNodeId) {
    let removedCred = false;
    if (typeof revokedNodeId === "string" && revokedNodeId.trim() && credPath) {
      try {
        const info = lstatSync(credPath, { throwIfNoEntry: false });
        const parsed = info && info.isFile() && !info.isSymbolicLink()
          ? this._readValidCredential(credPath)
          : null;
        if (parsed && parsed.nodeId === revokedNodeId.trim()) {
          rmSync(credPath, { force: true });
          removedCred = true;
        }
      } catch {}
    }
    try {
      const cfg = this.session.getEdgeConfig();
      const patch = { enabled: false };
      if (removedCred || cfg.credentialPath === credPath) {
        patch.credentialPath = null;
      }
      this.session.updateEdgeConfig(patch, this.getEdgeState());
    } catch {}
    this._updateEdgeState({
      enabled: false,
      state: "error",
      nodeId: null,
      targetId: null,
      credentialPath: null,
      holderPid: null,
      holderOwner: null,
      holderWorkspace: null,
      error: "当前电脑已在云端移除，如需继续使用请打开连接开关。",
    });
  }

  _scheduleManagedRestart() {
    if (this._disposed || this._restartTimer) return false;
    const cloudState = this.session.getState();
    const edgeCfg = this.session.getEdgeConfig();
    if (
      cloudState.mode !== "cloud" ||
      !cloudState.hasSession ||
      cloudState.account?.inviteRequired ||
      !edgeCfg.enabled ||
      this._restartAttempts >= 5
    ) {
      return false;
    }
    const delayMs = Math.min(
      30_000,
      this.restartBackoffBaseMs * 2 ** this._restartAttempts,
    );
    this._restartAttempts += 1;
    this._restartTimer = setTimeout(() => {
      this._restartTimer = null;
      if (this._disposed) return;
      void this.reconcile().catch(() => {});
    }, delayMs);
    this._restartTimer.unref?.();
    return true;
  }

  _processStderrLine(line, child, credPath, cfg, onRevoked, onAlreadyRunning) {
    if (!line) return;
    if (/is already running/u.test(line)) {
      onAlreadyRunning?.();
    }
    const stateMatch = /MORPHZ_EDGE_STATE=(online|sleeping|retrying)/u.exec(line);
    if (stateMatch) {
      const nextState = stateMatch[1];
      if (nextState === "online") {
        this._restartAttempts = 0;
        this._clearRestartTimer();
        if (this.managedChild === child && !this._stoppedChildren.has(child)) {
          this._updateEdgeState({
            state: "managed_online",
            holderPid: child.pid ?? null,
            holderOwner: "desktop",
            holderWorkspace: cfg.workspaceDir,
            error: null,
          });
        }
      } else if (nextState === "sleeping" || nextState === "retrying") {
        if (this.managedChild === child && !this._stoppedChildren.has(child)) {
          this._updateEdgeState({
            state: "managed_online",
            holderPid: child.pid ?? null,
            holderOwner: "desktop",
            holderWorkspace: cfg.workspaceDir,
            error: null,
          });
        }
      }
    }
    const revokedMatch = /MORPHZ_EDGE_REVOKED:\s*node_id=([^\s]+)/u.exec(line);
    if (revokedMatch) {
      onRevoked?.(revokedMatch[1]);
    }
  }

  async _spawnManaged(edgeBin, credPath, expectedNodeId) {
    this._clearRestartTimer();
    const cfg = this.session.getEdgeConfig();
    mkdirSync(cfg.workspaceDir, { recursive: true });
    const args = this._edgeArgs(edgeBin, [
      "--credential-file",
      credPath,
      "--workspace",
      cfg.workspaceDir,
      ...(cfg.lockWorkspace ? ["--lock-workspace"] : []),
      "run",
      "--owner",
      "desktop",
      "--target-name",
      defaultTargetDisplayName(),
    ]);
    const child = this.spawnImpl(edgeBin, args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    this.managedChild = child;

    let stdoutBuffer = "";
    let stderrBuffer = "";
    let stderrLineBuffer = "";
    let revokedByCloud = false;
    let alreadyRunningDetected = false;

    const triggerRevoked = (revokedId) => {
      if (revokedByCloud || this._stoppedChildren.has(child)) return;
      revokedByCloud = true;
      this._clearRestartTimer();
      this._handleRevokedCredential(credPath, revokedId);
    };

    child.stdout?.on("data", (chunk) => {
      stdoutBuffer += String(chunk);
      const lines = stdoutBuffer.split(/\r?\n/u);
      stdoutBuffer = lines.pop() ?? "";
      if (stdoutBuffer.length > 8192) {
        stdoutBuffer = stdoutBuffer.slice(-8192);
      }
      for (const line of lines) {
        const match = /Morphz Edge (\S+) is online; target=(\S+)/u.exec(line);
        if (match && this.managedChild === child && !this._stoppedChildren.has(child)) {
          this._restartAttempts = 0;
          this._clearRestartTimer();
          this._updateEdgeState({
            state: "managed_online",
            nodeId: match[1],
            targetId: match[2],
            credentialPath: credPath,
            binaryPath: edgeBin,
            holderPid: child.pid ?? null,
            holderOwner: "desktop",
            holderWorkspace: cfg.workspaceDir,
            error: null,
          });
        }
      }
    });

    child.stderr?.on("data", (chunk) => {
      const text = String(chunk);
      stderrBuffer = (stderrBuffer + text).slice(-8192);
      stderrLineBuffer += text;
      const lines = stderrLineBuffer.split(/\r?\n/u);
      stderrLineBuffer = lines.pop() ?? "";
      if (stderrLineBuffer.length > 8192) {
        stderrLineBuffer = stderrLineBuffer.slice(-8192);
      }
      for (const line of lines) {
        this._processStderrLine(
          line,
          child,
          credPath,
          cfg,
          triggerRevoked,
          () => {
            alreadyRunningDetected = true;
          },
        );
      }
    });

    const readiness = await new Promise((resolve) => {
      let settled = false;
      let finalized = false;
      let exitCodeSeen = null;
      let exitSignalSeen = null;
      let exitDrainTimer = null;

      const finish = (outcome) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (this._cancelPendingReadiness === cancelReadiness) {
          this._cancelPendingReadiness = null;
        }
        resolve(outcome);
      };
      const cancelReadiness = () => {
        child.stdout?.off?.("data", onData);
        finish({ ok: false, reason: "stopped" });
      };
      this._cancelPendingReadiness = cancelReadiness;

      const onData = (chunk) => {
        const text = String(chunk);
        const match = /Morphz Edge (\S+) is online; target=(\S+)/u.exec(text);
        if (match) {
          this._restartAttempts = 0;
          finish({
            ok: true,
            nodeId: match[1],
            targetId: match[2],
          });
        }
      };

      const finalizeExit = () => {
        if (finalized) return;
        finalized = true;
        if (exitDrainTimer) {
          clearTimeout(exitDrainTimer);
          exitDrainTimer = null;
        }
        child.stdout?.off?.("data", onData);
        if (stderrLineBuffer) {
          this._processStderrLine(
            stderrLineBuffer,
            child,
            credPath,
            cfg,
            triggerRevoked,
            () => {
              alreadyRunningDetected = true;
            },
          );
          stderrLineBuffer = "";
        }
        const wasStopped =
          this._stoppedChildren.has(child) ||
          this.stoppingChild === child ||
          this._disposed;
        const wasCurrentManaged = this.managedChild === child;
        if (wasCurrentManaged) {
          this.managedChild = null;
        }
        if (wasStopped) {
          finish({ ok: false, reason: "stopped" });
          return;
        }
        if (alreadyRunningDetected || /is already running/u.test(stderrBuffer)) {
          if (settled && wasCurrentManaged) {
            void this.reconcile().catch(() => {});
          }
          finish({ ok: false, reason: "already_running" });
          return;
        }
        if (revokedByCloud) {
          finish({
            ok: false,
            reason: "revoked",
            message: "当前电脑已在云端移除，如需继续使用请打开连接开关。",
          });
          return;
        }
        if (!wasCurrentManaged) {
          finish({ ok: false, reason: "stopped" });
          return;
        }
        const tailMsg = stderrBuffer.trim().split(/\r?\n/u).slice(-1)[0];
        const baseMsg =
          tailMsg ||
          `本机执行节点意外停止（code=${exitCodeSeen ?? "null"}, signal=${exitSignalSeen ?? "null"}）`;
        if (settled) {
          const scheduled = this._scheduleManagedRestart();
          const msg = scheduled
            ? baseMsg
            : `${baseMsg}（已达到自动重连上限，请检查网络后重新开启）`;
          this._updateEdgeState({
            state: "error",
            holderPid: null,
            holderOwner: null,
            error: msg,
          });
          return;
        }
        finish({
          ok: false,
          reason: "exit",
          message:
            tailMsg ||
            `morphz-edge 已退出（code=${exitCodeSeen ?? "null"}, signal=${exitSignalSeen ?? "null"}）`,
        });
      };

      child.stdout?.on("data", onData);
      child.once("error", (error) => {
        child.stdout?.off?.("data", onData);
        if (this.managedChild === child) {
          this.managedChild = null;
        }
        finish({ ok: false, reason: "error", message: error.message });
      });
      child.once("exit", (code, signal) => {
        exitCodeSeen = code;
        exitSignalSeen = signal;
        if (typeof child.stderr?.read === "function") {
          if (!exitDrainTimer && !finalized) {
            exitDrainTimer = setTimeout(finalizeExit, 25);
            exitDrainTimer.unref?.();
          }
        } else {
          finalizeExit();
        }
      });
      child.once?.("close", () => {
        finalizeExit();
      });
      const timer = setTimeout(() => {
        child.stdout?.off?.("data", onData);
        finish({ ok: true, pending: true });
      }, 4000);
      timer.unref?.();
    });

    if (readiness.ok) {
      if (!readiness.pending) {
        return this._updateEdgeState({
          enabled: true,
          state: "managed_online",
          nodeId: readiness.nodeId ?? expectedNodeId,
          targetId: readiness.targetId ?? `target-${expectedNodeId}-workspace`,
          workspaceDir: cfg.workspaceDir,
          lockWorkspace: cfg.lockWorkspace,
          credentialPath: credPath,
          binaryPath: edgeBin,
          holderPid: child.pid ?? null,
          holderOwner: "desktop",
          holderWorkspace: cfg.workspaceDir,
          error: null,
        });
      }
      if (this.managedChild === child && !this._stoppedChildren.has(child) && !this._disposed) {
        return this._updateEdgeState({
          enabled: true,
          state: "managed_online",
          nodeId: expectedNodeId,
          targetId: this.edgeState.targetId ?? `target-${expectedNodeId}-workspace`,
          workspaceDir: cfg.workspaceDir,
          lockWorkspace: cfg.lockWorkspace,
          credentialPath: credPath,
          binaryPath: edgeBin,
          holderPid: child.pid ?? null,
          holderOwner: "desktop",
          holderWorkspace: cfg.workspaceDir,
          error: null,
        });
      }
      return this.getEdgeState();
    }

    if (readiness.reason === "already_running") {
      const lockStatus = await this.inspectLockStatus(edgeBin, credPath).catch(() => null);
      if (lockStatus?.running && lockStatus.holder) {
        return this._updateEdgeState({
          state: "attached_external",
          nodeId: lockStatus.node_id ?? expectedNodeId,
          targetId:
            lockStatus.holder.target_id ||
            `target-${lockStatus.node_id ?? expectedNodeId}-workspace`,
          credentialPath: credPath,
          binaryPath: edgeBin,
          holderPid: lockStatus.holder.pid ?? null,
          holderOwner: lockStatus.holder.owner ?? "cli",
          holderWorkspace: lockStatus.holder.workspace_root ?? null,
          error: null,
        });
      }
    }

    if (readiness.reason !== "stopped" && readiness.reason !== "revoked") {
      let msg = readiness.message || "启动本机执行节点失败。";
      if (readiness.reason === "exit" && !this._scheduleManagedRestart()) {
        msg = `${msg}（已达到自动重连上限，请检查网络后重新开启）`;
      }
      this._updateEdgeState({
        state: "error",
        holderPid: null,
        holderOwner: null,
        error: msg,
      });
    }
    return this.getEdgeState();
  }

  async reconcile() {
    return this._enqueue(async () => {
      return this._reconcileInternal();
    });
  }

  async _reconcileInternal() {
    const cloudState = this.session.getState();
    const edgeCfg = this.session.getEdgeConfig();
    if (
      cloudState.mode !== "cloud" ||
      !cloudState.hasSession ||
      cloudState.account?.inviteRequired ||
      !edgeCfg.enabled
    ) {
      await this._stopManagedChild();
      return this._updateEdgeState({
        enabled: edgeCfg.enabled,
        state: "off",
        holderPid: null,
        holderOwner: null,
        holderWorkspace: null,
        error: null,
      });
    }

    try {
      const edgeBin = await this.resolveBinary();
      const { credentialPath, nodeId } = await this.resolveCredential(
        edgeBin,
        this.session.getActiveAccountId(),
      );
      const lockStatus = await this.inspectLockStatus(edgeBin, credentialPath);
      if (lockStatus.running && lockStatus.holder) {
        if (
          this.managedChild?.pid &&
          lockStatus.holder.pid === this.managedChild.pid
        ) {
          return this._updateEdgeState({
            enabled: true,
            state: "managed_online",
            nodeId: lockStatus.node_id ?? nodeId,
            targetId:
              lockStatus.holder.target_id || `target-${nodeId}-workspace`,
            workspaceDir: edgeCfg.workspaceDir,
            lockWorkspace: edgeCfg.lockWorkspace,
            credentialPath,
            binaryPath: edgeBin,
            holderPid: lockStatus.holder.pid,
            holderOwner: lockStatus.holder.owner ?? "desktop",
            holderWorkspace: lockStatus.holder.workspace_root ?? edgeCfg.workspaceDir,
            error: null,
          });
        }
        await this._stopManagedChild();
        return this._updateEdgeState({
          enabled: true,
          state: "attached_external",
          nodeId: lockStatus.node_id ?? nodeId,
          targetId:
            lockStatus.holder.target_id || `target-${nodeId}-workspace`,
          workspaceDir: edgeCfg.workspaceDir,
          lockWorkspace: edgeCfg.lockWorkspace,
          credentialPath,
          binaryPath: edgeBin,
          holderPid: lockStatus.holder.pid ?? null,
          holderOwner: lockStatus.holder.owner ?? "cli",
          holderWorkspace: lockStatus.holder.workspace_root ?? null,
          error: null,
        });
      }

      if (this.managedChild) {
        return this.getEdgeState();
      }
      return await this._spawnManaged(edgeBin, credentialPath, nodeId);
    } catch (error) {
      let msg =
        error instanceof Error ? error.message : "本机执行节点状态同步失败。";
      if (
        !this._disposed &&
        cloudState.mode === "cloud" &&
        cloudState.hasSession &&
        !cloudState.account?.inviteRequired &&
        edgeCfg.enabled &&
        !this._scheduleManagedRestart()
      ) {
        msg = `${msg}（已达到自动重连上限，请检查网络后重新开启）`;
      }
      return this._updateEdgeState({
        state: "error",
        error: msg,
      });
    }
  }

  async setEnabled(enabled, accountId = null) {
    return this._enqueue(async () => {
      const explicitId =
        typeof accountId === "string" && accountId ? accountId : null;
      const isActive = this._isActiveAccount(explicitId);
      if (isActive) {
        if (enabled) {
          this._restartAttempts = 0;
        }
        this._clearRestartTimer();
      }
      this.session.updateEdgeConfig(
        { enabled: Boolean(enabled) },
        isActive ? this.getEdgeState() : null,
        explicitId,
      );
      if (!isActive) {
        return this.getEdgeState();
      }
      return this._reconcileInternal();
    });
  }

  async chooseWorkspace(parentWindow, accountId = null) {
    if (!this.dialog) {
      throw new Error("当前环境不支持选择目录。");
    }
    const explicitId =
      typeof accountId === "string" && accountId ? accountId : null;
    const current = this.session.getEdgeConfig(explicitId);
    const res = await this.dialog.showOpenDialog(parentWindow, {
      title: "选择本机执行节点工作目录",
      defaultPath: current.workspaceDir,
      properties: ["openDirectory", "createDirectory"],
    });
    if (res.canceled || !res.filePaths?.[0]) {
      return this.getEdgeState();
    }
    const nextDir = res.filePaths[0];
    return this._enqueue(async () => {
      const isActive = this._isActiveAccount(explicitId);
      this.session.updateEdgeConfig(
        { workspaceDir: nextDir },
        isActive ? this.getEdgeState() : null,
        explicitId,
      );
      if (!isActive) {
        return this.getEdgeState();
      }
      this._updateEdgeState({ workspaceDir: nextDir });
      if (this.managedChild) {
        await this._stopManagedChild();
        return this._reconcileInternal();
      }
      return this.getEdgeState();
    });
  }

  async setLockWorkspace(locked, accountId = null) {
    return this._enqueue(async () => {
      const explicitId =
        typeof accountId === "string" && accountId ? accountId : null;
      const isActive = this._isActiveAccount(explicitId);
      this.session.updateEdgeConfig(
        { lockWorkspace: Boolean(locked) },
        isActive ? this.getEdgeState() : null,
        explicitId,
      );
      if (!isActive) {
        return this.getEdgeState();
      }
      this._updateEdgeState({ lockWorkspace: Boolean(locked) });
      if (this.managedChild) {
        await this._stopManagedChild();
        return this._reconcileInternal();
      }
      return this.getEdgeState();
    });
  }

  async takeOverFromExternal() {
    return this._enqueue(async () => {
      const edgeBin = await this.resolveBinary();
      const credPath =
        this.edgeState.credentialPath ??
        this.session.getEdgeConfig().credentialPath;
      if (!credPath) {
        return this._reconcileInternal();
      }
      const lockStatus = await this.inspectLockStatus(edgeBin, credPath);
      if (!lockStatus.running || !lockStatus.holder) {
        return this._spawnManaged(
          edgeBin,
          credPath,
          lockStatus.node_id ?? this.edgeState.nodeId ?? "edge-node",
        );
      }
      const holderPid = Number(lockStatus.holder.pid);
      if (this.managedChild?.pid && holderPid === this.managedChild.pid) {
        return this.getEdgeState();
      }
      if (!Number.isSafeInteger(holderPid) || holderPid <= 1 || holderPid === process.pid) {
        throw new Error("外部执行节点进程标识无效，无法安全接管。");
      }

      try {
        this.killProcess(holderPid, "SIGTERM");
      } catch (error) {
        if (error?.code !== "ESRCH") {
          throw new Error(
            `无法停止原执行节点进程（PID ${holderPid}）：${error?.message || "权限不足"}`,
          );
        }
      }

      const deadline = Date.now() + 5000;
      let latest = lockStatus;
      while (latest.running && Date.now() < deadline) {
        await this.delayImpl(250);
        latest = await this.inspectLockStatus(edgeBin, credPath);
      }
      if (latest.running) {
        const msg = "原有执行节点进程未在 5 秒内释放运行锁，请手动停止后重试。";
        this._updateEdgeState({ error: msg });
        throw new Error(msg);
      }
      return this._spawnManaged(
        edgeBin,
        credPath,
        latest.node_id ?? this.edgeState.nodeId ?? "edge-node",
      );
    });
  }

  async listLocalLeases() {
    const credPath =
      this.edgeState.credentialPath ??
      this.session.getEdgeConfig().credentialPath;
    if (!credPath || !existsSync(credPath)) return [];
    const edgeBin = await this.resolveBinary();
    const { stdout } = await this.execFileImpl(
      edgeBin,
      this._edgeArgs(edgeBin, ["--credential-file", credPath, "local-leases", "--json"]),
      { timeout: 5000 },
    );
    const parsed = JSON.parse(String(stdout || "[]"));
    return Array.isArray(parsed) ? parsed : [];
  }

  async revokeLocalLease(leaseId) {
    if (typeof leaseId !== "string" || !/^[a-zA-Z0-9._-]{1,200}$/u.test(leaseId)) {
      throw new Error("本机授权租约标识无效。");
    }
    const credPath =
      this.edgeState.credentialPath ??
      this.session.getEdgeConfig().credentialPath;
    if (!credPath || !existsSync(credPath)) return [];
    const edgeBin = await this.resolveBinary();
    await this.execFileImpl(
      edgeBin,
      this._edgeArgs(edgeBin, ["--credential-file", credPath, "revoke-local-lease", leaseId]),
      { timeout: 5000 },
    );
    return this.listLocalLeases();
  }

  async listCloudEdgeNodes(options = {}) {
    const state = this.session.getState();
    const explicitId =
      typeof options?.accountId === "string" && options.accountId
        ? options.accountId
        : null;
    const targetId = explicitId ?? this.session.getActiveAccountId();
    const targetAccount = this.session.getAccount(targetId);
    const allowed = explicitId
      ? this.session.hasAccount(explicitId)
      : state.mode === "cloud" && state.hasSession;
    if (!allowed) {
      return {
        agentId: targetAccount?.workspaceAgentId ?? "",
        serverUrl: "",
        sandboxNodeId: null,
        nextCursor: null,
        nodes: [],
      };
    }
    const workspaceOrigin = state.workspaceOrigin;
    const authedFetch = this.session.createAuthedFetch(this.fetchImpl, targetId);
    const cursor = typeof options?.cursor === "string" && options.cursor.trim() ? options.cursor.trim() : "";
    const qs = cursor ? `?limit=50&cursor=${encodeURIComponent(cursor)}` : "";
    const res = await authedFetch(
      `${workspaceOrigin}/api/cloud/edge/nodes${qs}`,
      { method: "GET", credentials: "omit", redirect: "error" },
    );
    if (!res.ok) {
      const payload = await res.json().catch(() => ({}));
      throw new Error(
        payload?.error?.message || `读取云端执行节点列表失败（HTTP ${res.status}）`,
      );
    }
    const data = await res.json().catch(() => ({}));
    return {
      agentId: typeof data.agentId === "string" ? data.agentId : (targetAccount?.workspaceAgentId ?? ""),
      serverUrl: normalizeServerUrl(data.serverUrl),
      sandboxNodeId: typeof data.sandboxNodeId === "string" && data.sandboxNodeId ? data.sandboxNodeId : null,
      nextCursor: typeof data.nextCursor === "string" && data.nextCursor ? data.nextCursor : null,
      nodes: Array.isArray(data.nodes) ? data.nodes : [],
    };
  }

  async revokeEdgeNode(targetNodeId, expectedRevision, accountId = null) {
    return this._enqueue(async () => {
      const explicitId =
        typeof accountId === "string" && accountId ? accountId : null;
      const targetId = explicitId ?? this.session.getActiveAccountId();
      const isActive = this._isActiveAccount(explicitId);
      const requestedNodeId =
        typeof targetNodeId === "string" && targetNodeId.trim()
          ? targetNodeId.trim()
          : null;
      if (requestedNodeId && !/^[a-zA-Z0-9._-]{1,200}$/u.test(requestedNodeId)) {
        throw new Error("执行节点标识无效。");
      }
      const hasExpectedRevision =
        typeof expectedRevision === "number" &&
        Number.isInteger(expectedRevision) &&
        expectedRevision >= 0;
      const deleteInit = {
        method: "DELETE",
        credentials: "omit",
        redirect: "error",
        ...(hasExpectedRevision
          ? {
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ expected_revision: expectedRevision }),
            }
          : {}),
      };

      if (!isActive) {
        if (!requestedNodeId || !this.session.hasAccount(targetId)) {
          throw new Error("未找到要移除的执行节点或对应云端账号。");
        }
        const { workspaceOrigin } = this.session.getState();
        const authedFetch = this.session.createAuthedFetch(this.fetchImpl, targetId);
        const res = await authedFetch(
          `${workspaceOrigin}/api/cloud/edge/nodes/${encodeURIComponent(requestedNodeId)}`,
          deleteInit,
        );
        if (!res.ok && res.status !== 404) {
          const payload = await res.json().catch(() => ({}));
          throw new Error(
            payload?.error?.message || `移除执行节点失败（HTTP ${res.status}）`,
          );
        }
        try {
          const accountEdgeCfg = this.session.getEdgeConfig(targetId);
          const credPath = accountEdgeCfg.credentialPath;
          const parsed = credPath ? this._readValidCredential(credPath) : null;
          if (parsed && parsed.nodeId === requestedNodeId) {
            const edgeBin = await this.resolveBinary().catch(() => null);
            const lockStatus = edgeBin
              ? await this.inspectLockStatus(edgeBin, credPath).catch(() => null)
              : null;
            if (!lockStatus?.running && existsSync(credPath)) {
              try {
                rmSync(credPath, { force: true });
              } catch {}
            }
            this.session.updateEdgeConfig({ credentialPath: null }, null, targetId);
          }
        } catch {}
        return this.getEdgeState();
      }

      const currentCredPath =
        this.edgeState.credentialPath ??
        this.session.getEdgeConfig(targetId).credentialPath;
      const currentValidCred = currentCredPath ? this._readValidCredential(currentCredPath) : null;
      const currentLocalNodeId = this.edgeState.nodeId ?? currentValidCred?.nodeId ?? null;

      const isRevokingCurrentLocal = !requestedNodeId || requestedNodeId === currentLocalNodeId;
      const nodeIdToRevoke = requestedNodeId ?? currentLocalNodeId;

      if (!isRevokingCurrentLocal) {
        const { workspaceOrigin } = this.session.getState();
        const authedFetch = this.session.createAuthedFetch(this.fetchImpl, targetId);
        const res = await authedFetch(
          `${workspaceOrigin}/api/cloud/edge/nodes/${encodeURIComponent(nodeIdToRevoke)}`,
          deleteInit,
        );
        if (!res.ok && res.status !== 404) {
          const payload = await res.json().catch(() => ({}));
          throw new Error(
            payload?.error?.message || `移除执行节点失败（HTTP ${res.status}）`,
          );
        }
        try {
          const defaultCredPath = join(this._edgeDir(), "credentials.json");
          const state = this.session.getState();
          const scopedCredPath = this._scopedCredentialPath(
            state.workspaceOrigin,
            this.session.getAccount(targetId)?.workspaceAgentId ?? "default",
          );
          const candidates = this._listCandidateCredentialFiles(
            currentCredPath,
            defaultCredPath,
            scopedCredPath,
          );
          const edgeBin = await this.resolveBinary().catch(() => null);
          for (const candidatePath of candidates) {
            if (candidatePath === currentCredPath) continue;
            const parsed = this._readValidCredential(candidatePath);
            if (!parsed || parsed.nodeId !== nodeIdToRevoke) continue;
            const lockStatus = edgeBin
              ? await this.inspectLockStatus(edgeBin, candidatePath).catch(() => null)
              : null;
            if (lockStatus && !lockStatus.running && existsSync(candidatePath)) {
              try {
                rmSync(candidatePath, { force: true });
              } catch {}
            }
          }
        } catch {}
        return this.getEdgeState();
      }

      await this._stopManagedChild();
      if (nodeIdToRevoke) {
        const { workspaceOrigin } = this.session.getState();
        const authedFetch = this.session.createAuthedFetch(this.fetchImpl, targetId);
        const res = await authedFetch(
          `${workspaceOrigin}/api/cloud/edge/nodes/${encodeURIComponent(nodeIdToRevoke)}`,
          deleteInit,
        );
        if (!res.ok && res.status !== 404) {
          const payload = await res.json().catch(() => ({}));
          throw new Error(
            payload?.error?.message || `解绑执行节点失败（HTTP ${res.status}）`,
          );
        }
      }
      if (
        currentCredPath &&
        this.edgeState.state !== "attached_external" &&
        existsSync(currentCredPath)
      ) {
        try {
          rmSync(currentCredPath, { force: true });
        } catch {}
      }
      this.session.updateEdgeConfig(
        { enabled: false, credentialPath: null },
        this.getEdgeState(),
        targetId,
      );
      return this._updateEdgeState({
        enabled: false,
        state: "off",
        nodeId: null,
        targetId: null,
        credentialPath: null,
        holderPid: null,
        holderOwner: null,
        holderWorkspace: null,
        error: null,
      });
    });
  }

  async _cloudJsonRequest(path, init, fallbackError, accountId = null) {
    const state = this.session.getState();
    const explicitId =
      typeof accountId === "string" && accountId ? accountId : null;
    const targetId = explicitId ?? this.session.getActiveAccountId();
    const allowed = explicitId
      ? this.session.hasAccount(explicitId)
      : state.mode === "cloud" && state.hasSession;
    if (!allowed) {
      throw new Error("请先登录并切换到云端工作空间。");
    }
    const authedFetch = this.session.createAuthedFetch(this.fetchImpl, targetId);
    const res = await authedFetch(`${state.workspaceOrigin}${path}`, {
      credentials: "omit",
      redirect: "error",
      ...init,
      headers: {
        "content-type": "application/json",
        ...(init?.headers ?? {}),
      },
    });
    const payload = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(
        payload?.error?.message ||
          payload?.message ||
          `${fallbackError}（HTTP ${res.status}）`,
      );
    }
    return payload;
  }

  async getCloudSandboxStatus(accountId = null) {
    return this._cloudJsonRequest(
      "/api/cloud/sandbox",
      { method: "GET" },
      "读取云端沙盒状态失败",
      accountId,
    );
  }

  async runCloudSandboxAction(action, body, accountId = null) {
    if (!["enable", "wake", "checkpoint", "disable"].includes(action)) {
      throw new Error("不支持的云端沙盒操作。");
    }
    return this._cloudJsonRequest(
      `/api/cloud/sandbox/${action}`,
      {
        method: "POST",
        body: JSON.stringify(body && typeof body === "object" ? body : {}),
      },
      "执行云端沙盒操作失败",
      accountId,
    );
  }

  async createCloudEdgePairing(options, accountId = null) {
    const payload = {};
    if (
      typeof options?.expires_in_seconds === "number" &&
      Number.isInteger(options.expires_in_seconds)
    ) {
      payload.expires_in_seconds = options.expires_in_seconds;
    }
    if (typeof options?.node_name === "string" && options.node_name.trim()) {
      payload.node_name = options.node_name.trim();
    }
    if (typeof options?.workspace === "string" && options.workspace.trim()) {
      payload.workspace = options.workspace.trim();
    }
    return this._cloudJsonRequest(
      "/api/cloud/edge-pairing",
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
      "生成节点配对命令失败",
      accountId,
    );
  }

  async renameCloudEdgeNode(nodeId, name, accountId = null) {
    const cleanId = typeof nodeId === "string" ? nodeId.trim() : "";
    if (!/^[a-zA-Z0-9._-]{1,200}$/u.test(cleanId)) {
      throw new Error("执行节点标识无效。");
    }
    if (name !== null && typeof name !== "string") {
      throw new Error("节点名称必须为字符串或空值。");
    }
    return this._cloudJsonRequest(
      `/api/cloud/edge/nodes/${encodeURIComponent(cleanId)}`,
      {
        method: "PATCH",
        body: JSON.stringify({ name }),
      },
      "重命名执行节点失败",
      accountId,
    );
  }

  handleSystemResume() {
    if (this._disposed) return Promise.resolve(this.getEdgeState());
    this._restartAttempts = 0;
    this._clearRestartTimer();
    const cloudState = this.session.getState();
    const edgeCfg = this.session.getEdgeConfig();
    if (
      cloudState.mode !== "cloud" ||
      !cloudState.hasSession ||
      cloudState.account?.inviteRequired ||
      !edgeCfg.enabled
    ) {
      return Promise.resolve(this.getEdgeState());
    }
    const childAlive =
      Boolean(this.managedChild) &&
      this.managedChild.exitCode == null &&
      !this.managedChild.killed;
    if (childAlive && this.edgeState.state !== "error") {
      return Promise.resolve(this.getEdgeState());
    }
    return this.reconcile();
  }

  async shutdown() {
    this._disposed = true;
    this._cancelPendingReadiness?.();
    this._clearRestartTimer();
    await this._enqueue(async () => {
      if (this.edgeState.state === "attached_external" && !this.managedChild) {
        // Never terminate an external CLI/service Edge process on Desktop quit.
        return;
      }
      await this._stopManagedChild();
    });
  }
}

module.exports = {
  CloudEdgeManager,
  normalizeServerUrl,
  edgePlatformTarget,
};
