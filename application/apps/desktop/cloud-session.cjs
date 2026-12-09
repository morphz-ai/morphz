const {
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} = require("node:fs");
const { randomUUID } = require("node:crypto");
const { homedir } = require("node:os");
const { dirname, isAbsolute, join } = require("node:path");

const DEFAULT_CLOUD_API_ORIGIN = "https://morphz.cloud";
const DEFAULT_WORKSPACE_ORIGIN = "https://morphz.ai";
const LEGACY_CLOUD_API_ORIGINS = new Set(["https://cloud.morphz.ai"]);
const LEGACY_WORKSPACE_ORIGINS = new Set(["https://my.morphz.ai"]);
const MAX_CONFIG_BYTES = 128 * 1024;

function normalizeOrigin(raw, label = "服务端地址") {
  let url;
  try {
    url = new URL(String(raw ?? "").trim());
  } catch {
    throw new Error(`${label}格式无效。`);
  }
  const isLocalLoopback =
    url.protocol === "http:" &&
    url.hostname === "127.0.0.1" &&
    Number(url.port) >= 1024 &&
    Number(url.port) <= 65535;
  if (
    (url.protocol !== "https:" && !isLocalLoopback) ||
    url.username ||
    url.password ||
    (url.pathname !== "/" && url.pathname !== "") ||
    url.search ||
    url.hash
  ) {
    throw new Error(
      `${label}仅支持 HTTPS 地址，或开发测试用本机回环地址。`,
    );
  }
  return url.origin;
}

function validateAuthorizeUrl(raw) {
  let url;
  try {
    url = new URL(String(raw ?? "").trim());
  } catch {
    throw new Error("登录授权链接无效。");
  }
  const isLocalLoopback =
    url.protocol === "http:" &&
    url.hostname === "127.0.0.1" &&
    Number(url.port) >= 1024 &&
    Number(url.port) <= 65535;
  if (
    (url.protocol !== "https:" && !isLocalLoopback) ||
    url.username ||
    url.password
  ) {
    throw new Error("登录授权链接不安全，已阻止打开。");
  }
  return url.href;
}

function defaultWorkspaceDirectory(homeDir = homedir()) {
  return join(homeDir, ".morphz", "workspace");
}

function createAbortableDelay(ms, signal) {
  if (signal?.aborted) {
    return Promise.reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function defaultAccountSnapshot(raw) {
  if (!raw || typeof raw !== "object") return null;
  if (typeof raw.githubLogin !== "string" || typeof raw.githubId !== "number") {
    return null;
  }
  return {
    githubLogin: raw.githubLogin,
    githubId: raw.githubId,
    inviteRequired: Boolean(raw.inviteRequired),
    workspaceAgentId:
      typeof raw.workspaceAgentId === "string" && raw.workspaceAgentId
        ? raw.workspaceAgentId
        : `u-${raw.githubId}`,
  };
}

class CloudSessionManager {
  constructor(options) {
    this.userDataDir = options.userDataDir;
    this.configPath = join(this.userDataDir, "desktop-cloud.json");
    this.safeStorage = options.safeStorage ?? null;
    this.fetchImpl = options.fetch ?? fetch;
    this.openExternal = options.openExternal ?? (async () => {});
    this.delayImpl = options.delay ?? createAbortableDelay;
    this.lockedToArgs = Boolean(options.lockedToArgs);
    this.homeDir = options.homeDir ?? homedir();
    this.onStateChanged = options.onStateChanged ?? (() => {});
    this.onLoginCompleted = options.onLoginCompleted ?? null;
    this.getEdgeState = options.getEdgeState ?? null;

    this.cloudApiOrigin = normalizeOrigin(
      options.cloudApiOrigin ?? DEFAULT_CLOUD_API_ORIGIN,
      "云端认证地址",
    );
    this.workspaceOrigin = normalizeOrigin(
      options.workspaceOrigin ?? DEFAULT_WORKSPACE_ORIGIN,
      "个人云端工作空间地址",
    );

    this.listeners = new Set();
    this.loginAbort = null;
    this.loginGeneration = 0;
    this.loginFlow = null;
    this.lastError = null;
    this.token = null;
    this._configMigrated = false;
    this._restoreCloudOnLogin = false;
    this._refresh401Promise = null;
    this._last401RefreshAt = 0;
    this.nowImpl = options.now ?? (() => Date.now());
    this.refreshCooldownMs =
      typeof options.refreshCooldownMs === "number" &&
      options.refreshCooldownMs >= 0
        ? options.refreshCooldownMs
        : 5000;

    this.persisted = this._loadConfig();
    if (!options.cloudApiOrigin && this.persisted.cloudApiOrigin) {
      this.cloudApiOrigin = this.persisted.cloudApiOrigin;
    }
    if (!options.workspaceOrigin && this.persisted.workspaceOrigin) {
      this.workspaceOrigin = this.persisted.workspaceOrigin;
    }
    if (
      this._configMigrated &&
      !options.cloudApiOrigin &&
      !options.workspaceOrigin
    ) {
      this._configMigrated = false;
      try {
        this._saveConfig();
      } catch {}
    }
  }

  _defaultConfig() {
    return {
      schemaVersion: 1,
      mode: "local",
      cloudApiOrigin: this.cloudApiOrigin,
      workspaceOrigin: this.workspaceOrigin,
      tokenStorage: null,
      encryptedToken: null,
      expiresAt: null,
      account: null,
      edge: {
        enabled: true,
        workspaceDir: defaultWorkspaceDirectory(this.homeDir),
        lockWorkspace: false,
        credentialPath: null,
      },
    };
  }

  _loadConfig() {
    const fallback = this._defaultConfig();
    let info;
    try {
      info = lstatSync(this.configPath, { throwIfNoEntry: false });
    } catch {
      return fallback;
    }
    if (!info) return fallback;
    if (
      !info.isFile() ||
      info.isSymbolicLink() ||
      info.size > MAX_CONFIG_BYTES ||
      (process.platform !== "win32" && info.mode & 0o077)
    ) {
      this.lastError = "云端配置文件权限或格式无效，已保留本地默认设置。";
      return fallback;
    }
    try {
      const parsed = JSON.parse(readFileSync(this.configPath, "utf8"));
      if (!parsed || typeof parsed !== "object") return fallback;
      const rawCloudApiOrigin = parsed.cloudApiOrigin
        ? normalizeOrigin(parsed.cloudApiOrigin, "云端认证地址")
        : fallback.cloudApiOrigin;
      const rawWorkspaceOrigin = parsed.workspaceOrigin
        ? normalizeOrigin(parsed.workspaceOrigin, "个人云端工作空间地址")
        : fallback.workspaceOrigin;
      const cloudApiOrigin = LEGACY_CLOUD_API_ORIGINS.has(rawCloudApiOrigin)
        ? DEFAULT_CLOUD_API_ORIGIN
        : rawCloudApiOrigin;
      const workspaceOrigin = LEGACY_WORKSPACE_ORIGINS.has(rawWorkspaceOrigin)
        ? DEFAULT_WORKSPACE_ORIGIN
        : rawWorkspaceOrigin;
      if (
        cloudApiOrigin !== rawCloudApiOrigin ||
        workspaceOrigin !== rawWorkspaceOrigin
      ) {
        this._configMigrated = true;
      }
      const edgeRaw = parsed.edge && typeof parsed.edge === "object" ? parsed.edge : {};
      const workspaceDir =
        typeof edgeRaw.workspaceDir === "string" && isAbsolute(edgeRaw.workspaceDir)
          ? edgeRaw.workspaceDir
          : fallback.edge.workspaceDir;
      const credentialPath =
        typeof edgeRaw.credentialPath === "string" &&
        isAbsolute(edgeRaw.credentialPath)
          ? edgeRaw.credentialPath
          : null;
      const desiredCloud = parsed.mode === "cloud";
      const config = {
        schemaVersion: 1,
        mode: desiredCloud ? "cloud" : "local",
        cloudApiOrigin,
        workspaceOrigin,
        tokenStorage:
          parsed.tokenStorage === "safeStorage" || parsed.tokenStorage === "plain"
            ? parsed.tokenStorage
            : null,
        encryptedToken:
          typeof parsed.encryptedToken === "string" && parsed.encryptedToken
            ? parsed.encryptedToken
            : null,
        expiresAt:
          typeof parsed.expiresAt === "string" && parsed.expiresAt
            ? parsed.expiresAt
            : null,
        account: defaultAccountSnapshot(parsed.account),
        edge: {
          enabled: edgeRaw.enabled !== false,
          workspaceDir,
          lockWorkspace: Boolean(edgeRaw.lockWorkspace),
          credentialPath,
        },
      };
      this.token = this._decryptToken(config);
      if (this.token && this._isTokenExpired(config.expiresAt)) {
        this.token = null;
        this.lastError = "云端登录状态已过期，请重新登录。";
      }
      if (!this.token) {
        config.tokenStorage = null;
        config.encryptedToken = null;
        if (desiredCloud) {
          config.mode = "local";
          this._restoreCloudOnLogin = true;
        }
      }
      return config;
    } catch {
      this.lastError = "无法读取云端配置，已回退到本机默认模式。";
      return fallback;
    }
  }

  _decryptToken(config) {
    if (!config.encryptedToken) return null;
    if (config.tokenStorage === "plain") {
      return config.encryptedToken;
    }
    if (config.tokenStorage === "safeStorage") {
      if (!this.safeStorage?.isEncryptionAvailable?.()) {
        this.lastError = "系统钥匙串当前不可用，请重新登录云端账号。";
        return null;
      }
      try {
        return this.safeStorage.decryptString(
          Buffer.from(config.encryptedToken, "base64"),
        );
      } catch {
        this.lastError = "已保存的云端登录凭据无法解密，请重新登录。";
        return null;
      }
    }
    return null;
  }

  _encryptToken(token) {
    if (!token) {
      return { tokenStorage: null, encryptedToken: null };
    }
    if (this.safeStorage?.isEncryptionAvailable?.()) {
      const encrypted = this.safeStorage.encryptString(token);
      return {
        tokenStorage: "safeStorage",
        encryptedToken: Buffer.from(encrypted).toString("base64"),
      };
    }
    return {
      tokenStorage: "plain",
      encryptedToken: token,
    };
  }

  _saveConfig() {
    mkdirSync(dirname(this.configPath), { recursive: true, mode: 0o700 });
    const existing = lstatSync(this.configPath, { throwIfNoEntry: false });
    if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
      throw new Error("云端配置文件路径不安全，已取消保存。");
    }
    const enc = this._encryptToken(this.token);
    const payload = {
      schemaVersion: 1,
      mode: this.persisted.mode,
      cloudApiOrigin: this.cloudApiOrigin,
      workspaceOrigin: this.workspaceOrigin,
      tokenStorage: enc.tokenStorage,
      encryptedToken: enc.encryptedToken,
      expiresAt: this.persisted.expiresAt,
      account: this.persisted.account,
      edge: this.persisted.edge,
    };
    const temp = `${this.configPath}.${randomUUID()}`;
    writeFileSync(temp, JSON.stringify(payload, null, 2), {
      mode: 0o600,
      flag: "wx",
    });
    renameSync(temp, this.configPath);
  }

  _emit(edgeState) {
    const snapshot = this.getState(edgeState);
    try {
      this.onStateChanged(snapshot);
    } catch {}
    for (const listener of this.listeners) {
      try {
        listener(snapshot);
      } catch {}
    }
    return snapshot;
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  getToken() {
    return this.token;
  }

  getMode() {
    return this.persisted.mode;
  }

  _isTokenExpired(expiresAt = this.persisted?.expiresAt) {
    if (typeof expiresAt !== "string" || !expiresAt.trim()) return false;
    const ms = Date.parse(expiresAt);
    if (!Number.isFinite(ms)) return false;
    return ms <= this.nowImpl();
  }

  consumeRestoreCloudOnLogin() {
    const val = this._restoreCloudOnLogin;
    this._restoreCloudOnLogin = false;
    return val;
  }

  shouldBootCloud() {
    return (
      !this.lockedToArgs &&
      this.persisted.mode === "cloud" &&
      Boolean(this.token) &&
      !this._isTokenExpired()
    );
  }

  getEdgeConfig() {
    return { ...this.persisted.edge };
  }

  updateEdgeConfig(patch, edgeState = null) {
    const next = { ...this.persisted.edge };
    if (typeof patch.enabled === "boolean") {
      next.enabled = patch.enabled;
    }
    if (typeof patch.lockWorkspace === "boolean") {
      next.lockWorkspace = patch.lockWorkspace;
    }
    if (typeof patch.workspaceDir === "string") {
      if (!isAbsolute(patch.workspaceDir)) {
        throw new Error("本机工作目录必须是绝对路径。");
      }
      next.workspaceDir = patch.workspaceDir;
    }
    if (patch.credentialPath !== undefined) {
      if (
        patch.credentialPath !== null &&
        (typeof patch.credentialPath !== "string" ||
          !isAbsolute(patch.credentialPath))
      ) {
        throw new Error("执行节点凭据路径无效。");
      }
      next.credentialPath = patch.credentialPath;
    }
    this.persisted.edge = next;
    this._saveConfig();
    return this._emit(edgeState);
  }

  setMode(mode, edgeState = null) {
    if (mode !== "local" && mode !== "cloud") {
      throw new Error("无效的工作空间模式。");
    }
    if (this.lockedToArgs) {
      throw new Error("当前由启动参数指定连接目标，无法在界面切换模式。");
    }
    if (mode === "cloud" && !this.token) {
      throw new Error("请先登录云端账号后再切换到云端工作空间。");
    }
    this.persisted.mode = mode;
    this._restoreCloudOnLogin = false;
    this.lastError = null;
    this._saveConfig();
    return this._emit(edgeState);
  }

  setError(message, edgeState = null) {
    this.lastError = message ? String(message) : null;
    return this._emit(edgeState);
  }

  getState(edgeState = null) {
    const resolvedEdge = edgeState ?? this.getEdgeState?.() ?? null;
    const edge = resolvedEdge ?? {
      enabled: this.persisted.edge.enabled,
      state: "off",
      nodeId: null,
      targetId: null,
      workspaceDir: this.persisted.edge.workspaceDir,
      lockWorkspace: this.persisted.edge.lockWorkspace,
      credentialPath: this.persisted.edge.credentialPath,
      binaryPath: null,
      holderPid: null,
      holderOwner: null,
      holderWorkspace: null,
      error: null,
    };
    return {
      mode: this.persisted.mode,
      lockedToArgs: this.lockedToArgs,
      hasSession: Boolean(this.token),
      workspaceOrigin: this.workspaceOrigin,
      cloudApiOrigin: this.cloudApiOrigin,
      account: this.persisted.account ? { ...this.persisted.account } : null,
      loginFlow: this.loginFlow ? { ...this.loginFlow } : null,
      edge,
      error: this.lastError,
    };
  }

  createAuthedFetch(baseFetch = this.fetchImpl) {
    return async (input, init = {}) => {
      const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      let targetOrigin = "";
      let pathname = "";
      try {
        const parsedUrl = new URL(rawUrl);
        targetOrigin = parsedUrl.origin;
        pathname = parsedUrl.pathname;
      } catch {
        targetOrigin = "";
        pathname = "";
      }
      const token = this.token;
      const shouldAttach =
        Boolean(token) && targetOrigin === this.workspaceOrigin;
      if (!shouldAttach) {
        return baseFetch(input, init);
      }
      const headers = new Headers(
        init.headers ?? (input instanceof Request ? input.headers : undefined),
      );
      if (!headers.has("authorization")) {
        headers.set("authorization", `Bearer ${token}`);
      }
      const res = await baseFetch(input, {
        ...init,
        headers,
      });
      if (res.status === 401 && pathname !== "/api/cloud/account") {
        void this._trigger401Refresh();
      }
      return res;
    };
  }

  _trigger401Refresh() {
    if (!this.token) return Promise.resolve(null);
    if (this._refresh401Promise) return this._refresh401Promise;
    const now = this.nowImpl();
    if (
      this._last401RefreshAt > 0 &&
      now - this._last401RefreshAt < this.refreshCooldownMs
    ) {
      return Promise.resolve(null);
    }
    this._last401RefreshAt = now;
    this._refresh401Promise = this.refreshAccount(this.getEdgeState?.() ?? null)
      .catch(() => null)
      .finally(() => {
        this._refresh401Promise = null;
      });
    return this._refresh401Promise;
  }

  handleSystemResume() {
    if (this.persisted.mode !== "cloud" || !this.token) {
      return Promise.resolve(null);
    }
    if (this._isTokenExpired()) {
      this.token = null;
      this.persisted.account = null;
      this.persisted.expiresAt = null;
      this.lastError = "云端登录状态已过期，请重新登录。";
      this._saveConfig();
      return Promise.resolve(this._emit(this.getEdgeState?.() ?? null));
    }
    if (this._refresh401Promise) return this._refresh401Promise;
    this._refresh401Promise = this.refreshAccount(this.getEdgeState?.() ?? null)
      .catch(() => null)
      .finally(() => {
        this._refresh401Promise = null;
      });
    return this._refresh401Promise;
  }

  async refreshAccount(edgeState = null) {
    if (!this.token) {
      this.persisted.account = null;
      this._saveConfig();
      return this._emit(edgeState);
    }
    const sentToken = this.token;
    const authedFetch = this.createAuthedFetch();
    const res = await authedFetch(`${this.workspaceOrigin}/api/cloud/account`, {
      method: "GET",
      credentials: "omit",
      redirect: "error",
    });
    if (this.token !== sentToken) {
      return this.getState(edgeState);
    }
    if (res.status === 401) {
      this.token = null;
      this.persisted.account = null;
      this.persisted.expiresAt = null;
      this.lastError = "云端登录状态已过期，请重新登录。";
      this._saveConfig();
      return this._emit(edgeState);
    }
    if (!res.ok) {
      const payload = await res.json().catch(() => ({}));
      const msg =
        payload?.error?.message || `读取云端账号信息失败（HTTP ${res.status}）`;
      this.lastError = msg;
      this._emit(edgeState);
      throw new Error(msg);
    }
    const data = await res.json();
    if (this.token !== sentToken) {
      return this.getState(edgeState);
    }
    const user = data?.user ?? {};
    const githubId = Number(user.githubId);
    const githubLogin =
      typeof user.githubLogin === "string" ? user.githubLogin : "";
    if (!githubLogin || !Number.isFinite(githubId)) {
      throw new Error("云端账号响应格式无效。");
    }
    this.persisted.account = {
      githubLogin,
      githubId,
      inviteRequired: Boolean(data.inviteRequired),
      workspaceAgentId:
        typeof data.workspaceAgentId === "string" && data.workspaceAgentId
          ? data.workspaceAgentId
          : `u-${githubId}`,
    };
    this.lastError = null;
    this._saveConfig();
    return this._emit(edgeState);
  }

  async startLogin() {
    this.cancelLogin({ silent: true });
    this.lastError = null;
    const generation = ++this.loginGeneration;
    const res = await this.fetchImpl(`${this.workspaceOrigin}/auth/desktop/start`, {
      method: "POST",
      credentials: "omit",
      redirect: "error",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ label: "morphz-desktop" }),
    });
    if (!res.ok) {
      const payload = await res.json().catch(() => ({}));
      const msg =
        payload?.error?.message || `发起云端登录失败（HTTP ${res.status}）`;
      this.lastError = msg;
      this._emit();
      throw new Error(msg);
    }
    const started = await res.json();
    const authorizeUrl = validateAuthorizeUrl(started.authorize_url);
    const state = String(started.state ?? "");
    const pollSecret = String(started.poll_secret ?? "");
    const userCode = String(started.user_code ?? "");
    const expiresInSeconds = Math.max(
      30,
      Number(started.expires_in_seconds ?? 300),
    );
    const pollIntervalMs = Math.max(
      500,
      Math.min(10000, Number(started.poll_interval_seconds ?? 2) * 1000),
    );
    if (!state || !pollSecret) {
      throw new Error("云端登录接口未返回完整的授权状态。");
    }
    const deadlineMs = Date.now() + expiresInSeconds * 1000;
    this.loginFlow = {
      state,
      userCode,
      authorizeUrl,
      expiresAt: new Date(deadlineMs).toISOString(),
    };
    const abort = new AbortController();
    this.loginAbort = abort;
    this._emit();
    try {
      await this.openExternal(authorizeUrl);
    } catch (error) {
      this.lastError =
        error instanceof Error ? error.message : "未能打开浏览器完成登录，请手动打开授权链接。";
      this._emit();
    }
    void this._pollLoginLoop({
      generation,
      state,
      pollSecret,
      pollIntervalMs,
      deadlineMs,
      signal: abort.signal,
    });
    return this.getState();
  }

  async _pollLoginLoop({
    generation,
    state,
    pollSecret,
    pollIntervalMs,
    deadlineMs,
    signal,
  }) {
    try {
      while (!signal.aborted && generation === this.loginGeneration) {
        if (Date.now() >= deadlineMs) {
          this.loginFlow = null;
          this.loginAbort = null;
          this.lastError = "云端登录超时，请重新发起登录。";
          this._emit();
          return;
        }
        await this.delayImpl(pollIntervalMs, signal);
        if (signal.aborted || generation !== this.loginGeneration) return;
        const pollRes = await this.fetchImpl(
          `${this.workspaceOrigin}/auth/desktop/poll`,
          {
            method: "POST",
            credentials: "omit",
            redirect: "error",
            signal,
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ state, poll_secret: pollSecret }),
          },
        );
        if (signal.aborted || generation !== this.loginGeneration) return;
        if (pollRes.status === 410) {
          this.loginFlow = null;
          this.loginAbort = null;
          this.lastError = "云端登录请求已失效，请重新发起登录。";
          this._emit();
          return;
        }
        if (!pollRes.ok) {
          const payload = await pollRes.json().catch(() => ({}));
          throw new Error(
            payload?.error?.message || `登录确认失败（HTTP ${pollRes.status}）`,
          );
        }
        const polled = await pollRes.json();
        if (polled?.status === "pending") {
          continue;
        }
        if (polled?.status === "complete" && typeof polled.token === "string") {
          this.token = polled.token;
          this._refresh401Promise = null;
          this._last401RefreshAt = 0;
          this.persisted.expiresAt =
            typeof polled.expiresAt === "string" ? polled.expiresAt : null;
          if (polled.user) {
            this.persisted.account = {
              githubLogin: String(polled.user.githubLogin ?? ""),
              githubId: Number(polled.user.githubId ?? 0),
              inviteRequired: Boolean(polled.inviteRequired),
              workspaceAgentId: `u-${Number(polled.user.githubId ?? 0)}`,
            };
          }
          this.loginFlow = null;
          this.loginAbort = null;
          this.lastError = null;
          this._saveConfig();
          try {
            await this.refreshAccount();
          } catch {}
          const snapshot = this._emit();
          if (this.onLoginCompleted) {
            await Promise.resolve(this.onLoginCompleted(snapshot)).catch(() => {});
          }
          return;
        }
        throw new Error("云端登录状态异常，请重试。");
      }
    } catch (error) {
      if (signal.aborted || error?.name === "AbortError") return;
      if (generation !== this.loginGeneration) return;
      this.loginFlow = null;
      this.loginAbort = null;
      this.lastError = error instanceof Error ? error.message : "云端登录失败。";
      this._emit();
    }
  }

  cancelLogin({ silent = false } = {}) {
    this.loginGeneration++;
    if (this.loginAbort) {
      this.loginAbort.abort();
      this.loginAbort = null;
    }
    const hadFlow = Boolean(this.loginFlow);
    this.loginFlow = null;
    if (!silent && hadFlow) {
      return this._emit();
    }
    return this.getState();
  }

  async redeemInvite(code) {
    if (!this.token) {
      throw new Error("请先登录云端账号。");
    }
    const trimmed = String(code ?? "").trim();
    if (!trimmed) {
      throw new Error("请输入内测邀请码。");
    }
    const authedFetch = this.createAuthedFetch();
    const res = await authedFetch(
      `${this.workspaceOrigin}/v1/me/invites/redeem`,
      {
        method: "POST",
        credentials: "omit",
        redirect: "error",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: trimmed }),
      },
    );
    if (!res.ok) {
      const payload = await res.json().catch(() => ({}));
      const msg =
        payload?.error?.message || `邀请码激活失败（HTTP ${res.status}）`;
      this.lastError = msg;
      this._emit();
      throw new Error(msg);
    }
    this.lastError = null;
    return this.refreshAccount();
  }

  async logout() {
    this.cancelLogin({ silent: true });
    const oldToken = this.token;
    if (oldToken) {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 4000);
        try {
          await this.fetchImpl(`${this.workspaceOrigin}/auth/logout`, {
            method: "POST",
            credentials: "omit",
            redirect: "error",
            signal: controller.signal,
            headers: { authorization: `Bearer ${oldToken}` },
          });
        } finally {
          clearTimeout(timer);
        }
      } catch {
        // 忽略网络撤销失败，确保本地登录态一定可退出
      }
    }
    this.token = null;
    this._refresh401Promise = null;
    this._last401RefreshAt = 0;
    this._restoreCloudOnLogin = false;
    this.persisted.account = null;
    this.persisted.expiresAt = null;
    this.lastError = null;
    if (!this.lockedToArgs) {
      this.persisted.mode = "local";
    }
    this._saveConfig();
    return this._emit();
  }
}

module.exports = {
  CloudSessionManager,
  DEFAULT_CLOUD_API_ORIGIN,
  DEFAULT_WORKSPACE_ORIGIN,
  normalizeOrigin,
  validateAuthorizeUrl,
};
