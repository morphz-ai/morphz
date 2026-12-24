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
const MAX_ACCOUNTS = 20;
const LEGACY_ACCOUNT_ID = "__legacy__";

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
  const hasGithub =
    typeof raw.githubLogin === "string" &&
    Boolean(raw.githubLogin.trim()) &&
    typeof raw.githubId === "number" &&
    Number.isFinite(raw.githubId) &&
    raw.githubId > 0;
  const userId =
    typeof raw.userId === "string" && raw.userId.trim()
      ? raw.userId.trim()
      : null;
  if (!hasGithub && !userId) {
    return null;
  }
  const fallbackAgentId = hasGithub
    ? `u-${raw.githubId}`
    : userId && userId.startsWith("acct_")
      ? `a-${userId.slice(5, 21)}`
      : userId;
  const identities = Array.isArray(raw.identities)
    ? raw.identities.filter((item) => item && typeof item === "object" && typeof item.provider === "string" && typeof item.subject === "string")
    : undefined;
  return {
    ...(userId ? { userId } : {}),
    githubLogin: hasGithub ? raw.githubLogin : null,
    githubId: hasGithub ? raw.githubId : null,
    ...(typeof raw.displayName === "string" && raw.displayName.trim()
      ? { displayName: raw.displayName.trim() }
      : {}),
    ...(typeof raw.primaryProvider === "string" && raw.primaryProvider.trim()
      ? { primaryProvider: raw.primaryProvider.trim() }
      : {}),
    ...(identities ? { identities } : {}),
    inviteRequired: Boolean(raw.inviteRequired),
    workspaceAgentId:
      typeof raw.workspaceAgentId === "string" && raw.workspaceAgentId
        ? raw.workspaceAgentId
        : fallbackAgentId,
  };
}

function canonicalAccountId(account) {
  if (!account) return null;
  if (typeof account.githubId === "number" && Number.isFinite(account.githubId) && account.githubId > 0) {
    return `u-${account.githubId}`;
  }
  if (typeof account.userId === "string" && account.userId.trim()) {
    return account.userId.trim();
  }
  if (typeof account.workspaceAgentId === "string" && account.workspaceAgentId) {
    return account.workspaceAgentId;
  }
  return null;
}

function accountDisplayLabel(account) {
  if (!account) return "云端账号";
  if (typeof account.githubLogin === "string" && account.githubLogin.trim()) {
    return `@${account.githubLogin.trim()}`;
  }
  if (typeof account.displayName === "string" && account.displayName.trim()) {
    return account.displayName.trim();
  }
  if (typeof account.userId === "string" && account.userId.trim()) {
    return account.userId.trim();
  }
  return "云端账号";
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
    this.isFreshInstall = Boolean(options.isFreshInstall);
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
    this.accounts = [];
    this._configMigrated = false;
    this._restoreCloudOnLogin = false;
    this._refresh401Promises = new Map();
    this._last401RefreshAtById = new Map();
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

  _defaultEdgeConfig() {
    return {
      enabled: true,
      workspaceDir: defaultWorkspaceDirectory(this.homeDir),
      lockWorkspace: false,
      credentialPath: null,
    };
  }

  _sanitizeEdgeConfig(raw) {
    const fallback = this._defaultEdgeConfig();
    const edgeRaw = raw && typeof raw === "object" ? raw : {};
    const workspaceDir =
      typeof edgeRaw.workspaceDir === "string" && isAbsolute(edgeRaw.workspaceDir)
        ? edgeRaw.workspaceDir
        : fallback.workspaceDir;
    const credentialPath =
      typeof edgeRaw.credentialPath === "string" &&
      isAbsolute(edgeRaw.credentialPath)
        ? edgeRaw.credentialPath
        : null;
    return {
      enabled: edgeRaw.enabled !== false,
      workspaceDir,
      lockWorkspace: Boolean(edgeRaw.lockWorkspace),
      credentialPath,
    };
  }

  _defaultConfig() {
    const firstInstall = this.isFreshInstall && !this.lockedToArgs;
    return {
      schemaVersion: 2,
      mode: "local",
      cloudApiOrigin: this.cloudApiOrigin,
      workspaceOrigin: this.workspaceOrigin,
      activeAccountId: null,
      welcomeCompleted: !firstInstall,
      tourCompleted: !firstInstall,
      edge: this._defaultEdgeConfig(),
    };
  }

  _findEntry(accountId) {
    if (typeof accountId !== "string" || !accountId) return null;
    return this.accounts.find((item) => item.id === accountId) ?? null;
  }

  _getActiveEntry() {
    const active = this._findEntry(this.persisted?.activeAccountId);
    if (active) return active;
    return null;
  }

  _resolveEntry(accountId = null) {
    if (typeof accountId === "string" && accountId) {
      return this._findEntry(accountId);
    }
    return this._getActiveEntry();
  }

  get token() {
    return this._getActiveEntry()?.token ?? null;
  }

  set token(value) {
    const nextToken = typeof value === "string" && value ? value : null;
    const active = this._getActiveEntry();
    if (!nextToken) {
      if (active) {
        active.token = null;
        active.tokenStorage = null;
        active.encryptedToken = null;
      }
      return;
    }
    if (active) {
      if (active.token !== nextToken) {
        active.token = nextToken;
        active.tokenStorage = null;
        active.encryptedToken = null;
      }
      this._refresh401Promises.delete(active.id);
      this._last401RefreshAtById.delete(active.id);
      return;
    }
    this.accounts.push({
      id: LEGACY_ACCOUNT_ID,
      account: null,
      activeAgentId: null,
      defaultAgentId: null,
      quota: null,
      token: nextToken,
      tokenStorage: null,
      encryptedToken: null,
      expiresAt: null,
      edge: this._defaultEdgeConfig(),
    });
    if (this.persisted) {
      this.persisted.activeAccountId = LEGACY_ACCOUNT_ID;
    }
  }

  _hydrateEntry(rawEntry) {
    if (!rawEntry || typeof rawEntry !== "object") return null;
    const account = defaultAccountSnapshot(rawEntry.account);
    const id =
      (typeof rawEntry.id === "string" && rawEntry.id.trim()) ||
      canonicalAccountId(account) ||
      LEGACY_ACCOUNT_ID;
    const tokenStorage =
      rawEntry.tokenStorage === "safeStorage" || rawEntry.tokenStorage === "plain"
        ? rawEntry.tokenStorage
        : null;
    const encryptedToken =
      typeof rawEntry.encryptedToken === "string" && rawEntry.encryptedToken
        ? rawEntry.encryptedToken
        : null;
    const expiresAt =
      typeof rawEntry.expiresAt === "string" && rawEntry.expiresAt
        ? rawEntry.expiresAt
        : null;
    const edge = this._sanitizeEdgeConfig(rawEntry.edge);
    const activeAgentId =
      typeof rawEntry.activeAgentId === "string" && rawEntry.activeAgentId.trim()
        ? rawEntry.activeAgentId.trim()
        : (account?.workspaceAgentId ?? id ?? null);
    const defaultAgentId =
      typeof rawEntry.defaultAgentId === "string" && rawEntry.defaultAgentId.trim()
        ? rawEntry.defaultAgentId.trim()
        : (account?.workspaceAgentId ?? id ?? null);
    const quota =
      rawEntry.quota && typeof rawEntry.quota === "object"
        ? { ...rawEntry.quota }
        : null;
    if (account && activeAgentId) {
      account.workspaceAgentId = activeAgentId;
    }
    const decrypted = this._decryptToken({ tokenStorage, encryptedToken });
    if (!decrypted) {
      return { expiredOrFailed: Boolean(encryptedToken), id };
    }
    if (this._isTokenExpired(expiresAt)) {
      this.lastError = "云端登录状态已过期，请重新登录。";
      return { expiredOrFailed: true, id };
    }
    return {
      expiredOrFailed: false,
      entry: {
        id,
        account,
        activeAgentId,
        defaultAgentId,
        quota,
        token: decrypted,
        tokenStorage,
        encryptedToken,
        expiresAt,
        edge,
      },
    };
  }

  _loadConfig() {
    this.accounts = [];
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

      const fallbackEdge = this._sanitizeEdgeConfig(parsed.edge);
      const desiredCloud = parsed.mode === "cloud";

      let requestedActiveId = null;
      const loaded = [];
      const seenIds = new Set();
      let activeFailed = false;

      if (parsed.schemaVersion === 2 && Array.isArray(parsed.accounts)) {
        requestedActiveId =
          typeof parsed.activeAccountId === "string" && parsed.activeAccountId.trim()
            ? parsed.activeAccountId.trim()
            : null;
        for (const rawItem of parsed.accounts) {
          if (loaded.length >= MAX_ACCOUNTS) break;
          const hydrated = this._hydrateEntry(rawItem);
          if (!hydrated) continue;
          if (hydrated.expiredOrFailed || !hydrated.entry) {
            if (requestedActiveId && hydrated.id === requestedActiveId) {
              activeFailed = true;
            }
            continue;
          }
          if (seenIds.has(hydrated.entry.id)) continue;
          seenIds.add(hydrated.entry.id);
          loaded.push(hydrated.entry);
        }
      } else {
        const hydrated = this._hydrateEntry({
          account: parsed.account,
          tokenStorage: parsed.tokenStorage,
          encryptedToken: parsed.encryptedToken,
          expiresAt: parsed.expiresAt,
          edge: parsed.edge,
        });
        if (hydrated?.entry) {
          loaded.push(hydrated.entry);
          requestedActiveId = hydrated.entry.id;
        } else {
          activeFailed = true;
        }
      }

      this.accounts = loaded;
      const activeEntry = requestedActiveId
        ? loaded.find((item) => item.id === requestedActiveId) ?? null
        : null;

      let mode = desiredCloud ? "cloud" : "local";
      let activeAccountId = activeEntry ? activeEntry.id : null;
      if (!activeEntry && desiredCloud) {
        mode = "local";
        activeAccountId = null;
        this._restoreCloudOnLogin = true;
        if (activeFailed && !this.lastError) {
          this.lastError = "云端登录状态已过期，请重新登录。";
        }
      }

      return {
        schemaVersion: 2,
        mode,
        cloudApiOrigin,
        workspaceOrigin,
        activeAccountId,
        welcomeCompleted:
          loaded.length > 0 || desiredCloud
            ? true
            : typeof parsed.welcomeCompleted === "boolean"
              ? parsed.welcomeCompleted
              : true,
        tourCompleted:
          typeof parsed.tourCompleted === "boolean"
            ? parsed.tourCompleted
            : true,
        edge: activeEntry ? { ...activeEntry.edge } : fallbackEdge,
      };
    } catch {
      this.accounts = [];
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

  _encryptEntryToken(entry) {
    if (!entry?.token) {
      return { tokenStorage: null, encryptedToken: null };
    }
    if (entry.encryptedToken && entry.tokenStorage) {
      return {
        tokenStorage: entry.tokenStorage,
        encryptedToken: entry.encryptedToken,
      };
    }
    const enc = this._encryptToken(entry.token);
    entry.tokenStorage = enc.tokenStorage;
    entry.encryptedToken = enc.encryptedToken;
    return enc;
  }

  _saveConfig() {
    mkdirSync(dirname(this.configPath), { recursive: true, mode: 0o700 });
    const existing = lstatSync(this.configPath, { throwIfNoEntry: false });
    if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
      throw new Error("云端配置文件路径不安全，已取消保存。");
    }

    const serializedAccounts = [];
    for (const entry of this.accounts) {
      if (!entry.token) continue;
      const enc = this._encryptEntryToken(entry);
      serializedAccounts.push({
        id: entry.id,
        account: entry.account,
        activeAgentId: entry.activeAgentId ?? entry.account?.workspaceAgentId ?? entry.id,
        defaultAgentId: entry.defaultAgentId ?? entry.account?.workspaceAgentId ?? entry.id,
        quota: entry.quota ?? null,
        tokenStorage: enc.tokenStorage,
        encryptedToken: enc.encryptedToken,
        expiresAt: entry.expiresAt ?? null,
        edge: this._sanitizeEdgeConfig(entry.edge),
      });
    }

    const active = this._getActiveEntry();
    const activeEnc = active
      ? this._encryptEntryToken(active)
      : { tokenStorage: null, encryptedToken: null };

    const payload = {
      schemaVersion: 2,
      mode: this.persisted.mode,
      cloudApiOrigin: this.cloudApiOrigin,
      workspaceOrigin: this.workspaceOrigin,
      activeAccountId: active?.id ?? null,
      welcomeCompleted: this.persisted.welcomeCompleted !== false,
      tourCompleted: this.persisted.tourCompleted !== false,
      accounts: serializedAccounts,
      tokenStorage: activeEnc.tokenStorage,
      encryptedToken: activeEnc.encryptedToken,
      expiresAt: active?.expiresAt ?? null,
      account: active?.account ?? null,
      edge: active ? this._sanitizeEdgeConfig(active.edge) : this.persisted.edge,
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

  getActiveAccountId() {
    return this._getActiveEntry()?.id ?? null;
  }

  hasAccount(accountId) {
    return Boolean(this._findEntry(accountId)?.token);
  }

  getToken(accountId = null) {
    return this._resolveEntry(accountId)?.token ?? null;
  }

  getAccount(accountId = null) {
    const account = this._resolveEntry(accountId)?.account;
    return account ? { ...account } : null;
  }

  getMode() {
    return this.persisted.mode;
  }

  _isTokenExpired(expiresAt = this._getActiveEntry()?.expiresAt) {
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

  isWelcomePending() {
    return !this.lockedToArgs && this.persisted.welcomeCompleted === false;
  }

  completeWelcome(choice = "local", edgeState = null) {
    if (choice !== "local" && choice !== "cloud") {
      throw new Error("无效的引导模式选择。");
    }
    this.persisted.welcomeCompleted = true;
    this._saveConfig();
    return this._emit(edgeState);
  }

  setTourCompleted(completed = true, edgeState = null) {
    this.persisted.tourCompleted = Boolean(completed);
    this._saveConfig();
    return this._emit(edgeState);
  }

  shouldBootCloud() {
    const active = this._getActiveEntry();
    return (
      !this.lockedToArgs &&
      this.persisted.mode === "cloud" &&
      Boolean(active?.token) &&
      !this._isTokenExpired(active?.expiresAt)
    );
  }

  getEdgeConfig(accountId = null) {
    const entry = this._resolveEntry(accountId);
    if (entry) {
      return { ...entry.edge };
    }
    return { ...this.persisted.edge };
  }

  updateEdgeConfig(patch, edgeState = null, accountId = null) {
    const explicitId = typeof accountId === "string" && accountId ? accountId : null;
    const target = explicitId ? this._findEntry(explicitId) : this._getActiveEntry();
    if (explicitId && !target) {
      throw new Error("未找到对应的云端账号。");
    }
    const base = target ? target.edge : this.persisted.edge;
    const next = { ...base };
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
    if (target) {
      target.edge = next;
    }
    if (!target || target.id === this.getActiveAccountId()) {
      this.persisted.edge = next;
    }
    this._saveConfig();
    const isActive = !target || target.id === this.getActiveAccountId();
    return this._emit(isActive ? edgeState : null);
  }

  setMode(mode, edgeState = null, accountId = null) {
    if (mode !== "local" && mode !== "cloud") {
      throw new Error("无效的工作空间模式。");
    }
    if (this.lockedToArgs) {
      throw new Error("当前由启动参数指定连接目标，无法在界面切换模式。");
    }
    if (typeof accountId === "string" && accountId) {
      const target = this._findEntry(accountId);
      if (!target || !target.token) {
        throw new Error("未找到对应的云端账号，请重新登录。");
      }
      this.persisted.activeAccountId = target.id;
      this.persisted.edge = { ...target.edge };
    }
    if (mode === "cloud" && !this.getToken()) {
      throw new Error("请先登录云端账号后再切换到云端工作空间。");
    }
    this.persisted.mode = mode;
    if (mode === "cloud") {
      this.persisted.welcomeCompleted = true;
    }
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
    const active = this._getActiveEntry();
    const resolvedEdge = edgeState ?? this.getEdgeState?.() ?? null;
    const edgeCfg = active ? active.edge : this.persisted.edge;
    const edge = resolvedEdge ?? {
      enabled: edgeCfg.enabled,
      state: "off",
      nodeId: null,
      targetId: null,
      workspaceDir: edgeCfg.workspaceDir,
      lockWorkspace: edgeCfg.lockWorkspace,
      credentialPath: edgeCfg.credentialPath,
      binaryPath: null,
      holderPid: null,
      holderOwner: null,
      holderWorkspace: null,
      error: null,
    };
    const accounts = this.accounts
      .filter((entry) => Boolean(entry.token) && Boolean(entry.account))
      .map((entry) => ({
        id: entry.id,
        account: { ...entry.account },
        activeAgentId: this.getActiveAgentId(entry.id),
        defaultAgentId:
          entry.defaultAgentId ?? entry.account?.workspaceAgentId ?? entry.id,
        quota: entry.quota ? { ...entry.quota } : null,
        expiresAt: entry.expiresAt ?? null,
        edge: { ...entry.edge },
      }));
    return {
      mode: this.persisted.mode,
      lockedToArgs: this.lockedToArgs,
      hasSession: Boolean(active?.token),
      activeAccountId: active?.id ?? null,
      activeAgentId: active ? this.getActiveAgentId(active.id) : null,
      defaultAgentId: active
        ? (active.defaultAgentId ?? active.account?.workspaceAgentId ?? active.id)
        : null,
      quota: active?.quota ? { ...active.quota } : null,
      welcomeCompleted: this.persisted.welcomeCompleted !== false,
      tourCompleted: this.persisted.tourCompleted !== false,
      workspaceOrigin: this.workspaceOrigin,
      cloudApiOrigin: this.cloudApiOrigin,
      account: active?.account ? { ...active.account } : null,
      accounts,
      loginFlow: this.loginFlow ? { ...this.loginFlow } : null,
      edge,
      error: this.lastError,
    };
  }

  createAuthedFetch(baseFetch = this.fetchImpl, accountId = null, options = {}) {
    const pinnedId = typeof accountId === "string" && accountId ? accountId : null;
    const pinnedAgentId =
      typeof options?.agentId === "string" && options.agentId.trim()
        ? options.agentId.trim()
        : null;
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
      const targetId = pinnedId ?? this.getActiveAccountId();
      const token = targetId ? this.getToken(targetId) : null;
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
      const activeAgentId = pinnedAgentId ?? this.getActiveAgentId(targetId);
      if (activeAgentId && !headers.has("x-morphz-agent-id")) {
        headers.set("x-morphz-agent-id", activeAgentId);
      }
      const res = await baseFetch(input, {
        ...init,
        headers,
      });
      if (res.status === 401 && pathname !== "/api/cloud/account") {
        void this._trigger401Refresh(targetId);
      }
      return res;
    };
  }

  _trigger401Refresh(accountId = null) {
    const targetId = accountId ?? this.getActiveAccountId();
    if (!targetId || !this.getToken(targetId)) return Promise.resolve(null);
    const existing = this._refresh401Promises.get(targetId);
    if (existing) return existing;
    const now = this.nowImpl();
    const lastAt = this._last401RefreshAtById.get(targetId) ?? 0;
    if (lastAt > 0 && now - lastAt < this.refreshCooldownMs) {
      return Promise.resolve(null);
    }
    this._last401RefreshAtById.set(targetId, now);
    const edgeArg =
      targetId === this.getActiveAccountId()
        ? (this.getEdgeState?.() ?? null)
        : null;
    const pending = this.refreshAccount(edgeArg, targetId)
      .catch(() => null)
      .finally(() => {
        if (this._refresh401Promises.get(targetId) === pending) {
          this._refresh401Promises.delete(targetId);
        }
      });
    this._refresh401Promises.set(targetId, pending);
    return pending;
  }

  handleSystemResume() {
    const active = this._getActiveEntry();
    if (this.persisted.mode !== "cloud" || !active?.token) {
      return Promise.resolve(null);
    }
    const targetId = active.id;
    if (this._isTokenExpired(active.expiresAt)) {
      this._removeAccountEntry(targetId);
      this.persisted.activeAccountId = null;
      this.lastError = "云端登录状态已过期，请重新登录。";
      this._saveConfig();
      return Promise.resolve(this._emit(this.getEdgeState?.() ?? null));
    }
    const existing = this._refresh401Promises.get(targetId);
    if (existing) return existing;
    const pending = this.refreshAccount(this.getEdgeState?.() ?? null, targetId)
      .catch(() => null)
      .finally(() => {
        if (this._refresh401Promises.get(targetId) === pending) {
          this._refresh401Promises.delete(targetId);
        }
      });
    this._refresh401Promises.set(targetId, pending);
    return pending;
  }

  _removeAccountEntry(accountId) {
    this.accounts = this.accounts.filter((item) => item.id !== accountId);
    this._refresh401Promises.delete(accountId);
    this._last401RefreshAtById.delete(accountId);
  }

  async refreshAccount(edgeState = null, accountId = null) {
    const targetId =
      typeof accountId === "string" && accountId
        ? accountId
        : this.getActiveAccountId();
    const entry = targetId ? this._findEntry(targetId) : null;
    if (!entry || !entry.token) {
      this._saveConfig();
      return this._emit(edgeState);
    }
    const sentToken = entry.token;
    const res = await this.fetchImpl(`${this.workspaceOrigin}/api/cloud/account`, {
      method: "GET",
      credentials: "omit",
      redirect: "error",
      headers: { authorization: `Bearer ${sentToken}` },
    });
    const currentEntry = this._findEntry(targetId);
    if (!currentEntry || currentEntry.token !== sentToken) {
      return this.getState(edgeState);
    }
    const isActive = targetId === this.getActiveAccountId();
    const emitEdge = isActive ? edgeState : null;
    if (res.status === 401) {
      const expiredLabel = currentEntry.account ? accountDisplayLabel(currentEntry.account) : null;
      this._removeAccountEntry(targetId);
      if (isActive) {
        this.persisted.activeAccountId = null;
        this.lastError = "云端登录状态已过期，请重新登录。";
      } else {
        this.lastError = expiredLabel
          ? `${expiredLabel} 的登录状态已过期，请重新登录。`
          : "该云端账号的登录状态已过期，请重新登录。";
      }
      this._saveConfig();
      return this._emit(emitEdge);
    }
    if (!res.ok) {
      const payload = await res.json().catch(() => ({}));
      const msg =
        payload?.error?.message || `读取云端账号信息失败（HTTP ${res.status}）`;
      this.lastError = msg;
      this._emit(emitEdge);
      throw new Error(msg);
    }
    const data = await res.json();
    const latestEntry = this._findEntry(targetId);
    if (!latestEntry || latestEntry.token !== sentToken) {
      return this.getState(edgeState);
    }
    const user = data?.user ?? {};
    const rawGithubId = user.githubId === null || user.githubId === undefined ? NaN : Number(user.githubId);
    const hasGithub =
      typeof user.githubLogin === "string" &&
      Boolean(user.githubLogin.trim()) &&
      Number.isFinite(rawGithubId) &&
      rawGithubId > 0;
    const userId =
      typeof user.userId === "string" && user.userId.trim()
        ? user.userId.trim()
        : null;
    if (!hasGithub && !userId) {
      throw new Error("云端账号响应格式无效。");
    }
    const canonicalId = hasGithub ? `u-${rawGithubId}` : userId;
    const defaultAgentId =
      typeof data.defaultAgentId === "string" && data.defaultAgentId
        ? data.defaultAgentId
        : typeof data.workspaceAgentId === "string" && data.workspaceAgentId
          ? data.workspaceAgentId
          : canonicalId;
    const resolvedActiveAgentId =
      (typeof latestEntry.activeAgentId === "string" && latestEntry.activeAgentId) ||
      (typeof data.workspaceAgentId === "string" && data.workspaceAgentId) ||
      defaultAgentId;
    const resolvedQuota =
      data.quota && typeof data.quota === "object"
        ? { ...data.quota }
        : (latestEntry.quota ?? null);
    const refreshedExpiresAt =
      typeof data.sessionExpiresAt === "string" &&
      Number.isFinite(Date.parse(data.sessionExpiresAt))
        ? data.sessionExpiresAt
        : latestEntry.expiresAt;
    const accountSnap = {
      ...(userId ? { userId } : {}),
      githubLogin: hasGithub ? user.githubLogin : null,
      githubId: hasGithub ? rawGithubId : null,
      ...(typeof user.displayName === "string" && user.displayName.trim()
        ? { displayName: user.displayName.trim() }
        : {}),
      ...(typeof user.primaryProvider === "string" && user.primaryProvider.trim()
        ? { primaryProvider: user.primaryProvider.trim() }
        : {}),
      ...(Array.isArray(user.identities) ? { identities: user.identities } : {}),
      inviteRequired: Boolean(data.inviteRequired),
      workspaceAgentId: resolvedActiveAgentId,
    };

    if (latestEntry.id === canonicalId) {
      latestEntry.account = accountSnap;
      latestEntry.activeAgentId = resolvedActiveAgentId;
      latestEntry.defaultAgentId = defaultAgentId;
      latestEntry.quota = resolvedQuota;
      latestEntry.expiresAt = refreshedExpiresAt;
    } else {
      const duplicate = this._findEntry(canonicalId);
      if (duplicate) {
        duplicate.account = accountSnap;
        duplicate.activeAgentId =
          (typeof duplicate.activeAgentId === "string" && duplicate.activeAgentId) ||
          resolvedActiveAgentId;
        if (duplicate.account) {
          duplicate.account.workspaceAgentId = duplicate.activeAgentId;
        }
        duplicate.defaultAgentId = defaultAgentId;
        duplicate.quota = resolvedQuota;
        duplicate.token = latestEntry.token;
        duplicate.tokenStorage = latestEntry.tokenStorage;
        duplicate.encryptedToken = latestEntry.encryptedToken;
        duplicate.expiresAt = refreshedExpiresAt;
        this._removeAccountEntry(latestEntry.id);
      } else {
        latestEntry.id = canonicalId;
        latestEntry.account = accountSnap;
        latestEntry.activeAgentId = resolvedActiveAgentId;
        latestEntry.defaultAgentId = defaultAgentId;
        latestEntry.quota = resolvedQuota;
        latestEntry.expiresAt = refreshedExpiresAt;
      }
      if (this.persisted.activeAccountId === targetId) {
        this.persisted.activeAccountId = canonicalId;
      }
    }
    this.lastError = null;
    this._saveConfig();
    return this._emit(emitEdge);
  }

  async getLoginProviders() {
    try {
      const res = await this.fetchImpl(
        `${this.workspaceOrigin}/auth/providers?surface=desktop_browser`,
        {
          method: "GET",
          credentials: "omit",
          redirect: "error",
        },
      );
      if (!res.ok) {
        return {
          providers: [{ id: "github", label: "GitHub", authProtocol: "oauth2", supportsPkce: false, supportsExplicitBind: true }],
          emailOtpEnabled: false,
        };
      }
      const data = await res.json();
      const providers = Array.isArray(data?.providers)
        ? data.providers.filter((item) => item && typeof item.id === "string" && typeof item.label === "string")
        : [];
      return {
        providers,
        emailOtpEnabled: Boolean(data?.emailOtpEnabled),
      };
    } catch {
      return {
        providers: [{ id: "github", label: "GitHub", authProtocol: "oauth2", supportsPkce: false, supportsExplicitBind: true }],
        emailOtpEnabled: false,
      };
    }
  }

  async startLogin(options = {}) {
    this.cancelLogin({ silent: true });
    this.lastError = null;
    const generation = ++this.loginGeneration;
    const provider =
      typeof options?.provider === "string" && options.provider.trim()
        ? options.provider.trim()
        : undefined;
    const prompt =
      options?.prompt === "select_account"
        ? "select_account"
        : options?.prompt === null
          ? undefined
          : this.accounts.length > 0
            ? "select_account"
            : undefined;
    const res = await this.fetchImpl(`${this.workspaceOrigin}/auth/desktop/start`, {
      method: "POST",
      credentials: "omit",
      redirect: "error",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        label: "morphz-desktop",
        ...(provider && provider !== "github" ? { provider } : {}),
        ...(prompt ? { prompt } : {}),
      }),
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

  _upsertLoggedInAccount({ token, expiresAt, account }) {
    const canonicalId = canonicalAccountId(account) ?? LEGACY_ACCOUNT_ID;
    const existing = this._findEntry(canonicalId);
    if (existing) {
      existing.token = token;
      existing.tokenStorage = null;
      existing.encryptedToken = null;
      existing.expiresAt = expiresAt;
      if (account) {
        const preservedActive =
          typeof existing.activeAgentId === "string" && existing.activeAgentId
            ? existing.activeAgentId
            : (account.workspaceAgentId ?? canonicalId);
        existing.activeAgentId = preservedActive;
        existing.account = { ...account, workspaceAgentId: preservedActive };
      }
      this._refresh401Promises.delete(existing.id);
      this._last401RefreshAtById.delete(existing.id);
      return { entry: existing, isNewAccount: false };
    }
    if (this.accounts.length >= MAX_ACCOUNTS) {
      throw new Error(`最多支持同时登录 ${MAX_ACCOUNTS} 个云端账号。`);
    }
    const initialAgentId = account?.workspaceAgentId ?? canonicalId;
    const entry = {
      id: canonicalId,
      account,
      activeAgentId: initialAgentId,
      defaultAgentId: initialAgentId,
      quota: null,
      token,
      tokenStorage: null,
      encryptedToken: null,
      expiresAt,
      edge: this._defaultEdgeConfig(),
    };
    this.accounts.push(entry);
    return { entry, isNewAccount: true };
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
        if (pollRes.status === 403) {
          const payload = await pollRes.json().catch(() => ({}));
          this.loginFlow = null;
          this.loginAbort = null;
          this.lastError =
            payload?.error?.message || "授权已取消或被拒绝，请重试。";
          this._emit();
          return;
        }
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
          const expiresAt =
            typeof polled.expiresAt === "string" ? polled.expiresAt : null;
          const polledAccount = polled.user
            ? defaultAccountSnapshot({
                ...polled.user,
                inviteRequired: Boolean(polled.inviteRequired),
              })
            : null;
          const previousActiveId = this.getActiveAccountId();
          const candidateId = canonicalAccountId(polledAccount) ?? LEGACY_ACCOUNT_ID;
          const isActiveCloudDifferentAccount =
            this.persisted.mode === "cloud" &&
            Boolean(previousActiveId) &&
            previousActiveId !== candidateId;

          const { entry, isNewAccount } = this._upsertLoggedInAccount({
            token: polled.token,
            expiresAt,
            account: polledAccount,
          });

          if (!isActiveCloudDifferentAccount) {
            this.persisted.activeAccountId = entry.id;
            this.persisted.edge = { ...entry.edge };
          }

          this.loginFlow = null;
          this.loginAbort = null;
          this.lastError = null;
          this._saveConfig();
          const savedToken = entry.token;
          try {
            await this.refreshAccount(null, entry.id);
          } catch {}
          const refreshedEntry =
            this.accounts.find((item) => item.token === savedToken) ??
            this._findEntry(entry.id) ??
            entry;
          const inviteRequired = Boolean(refreshedEntry.account?.inviteRequired);
          if (!inviteRequired) {
            this.persisted.welcomeCompleted = true;
            this._saveConfig();
          }
          if (
            isActiveCloudDifferentAccount &&
            !this.onLoginCompleted &&
            !inviteRequired
          ) {
            this.persisted.activeAccountId = refreshedEntry.id;
            this.persisted.edge = { ...refreshedEntry.edge };
            this._saveConfig();
          }
          const snapshot = this._emit();
          if (this.onLoginCompleted) {
            await Promise.resolve(
              this.onLoginCompleted(snapshot, {
                accountId: refreshedEntry.id,
                inviteRequired,
                isNewAccount,
              }),
            ).catch(() => {});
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

  getActiveAgentId(accountId = null) {
    const entry = this._resolveEntry(accountId);
    if (!entry) return null;
    return (
      (typeof entry.activeAgentId === "string" && entry.activeAgentId.trim()) ||
      (typeof entry.account?.workspaceAgentId === "string" && entry.account.workspaceAgentId.trim()) ||
      (typeof entry.defaultAgentId === "string" && entry.defaultAgentId.trim()) ||
      entry.id ||
      null
    );
  }

  setActiveAgentId(agentId, accountId = null, edgeState = null) {
    const normalized = typeof agentId === "string" ? agentId.trim() : "";
    if (!normalized) {
      throw new Error("无效的云端智能体 ID。");
    }
    const entry = this._resolveEntry(accountId);
    if (!entry || !entry.token) {
      throw new Error("请先登录云端账号。");
    }
    entry.activeAgentId = normalized;
    if (entry.account) {
      entry.account = { ...entry.account, workspaceAgentId: normalized };
    }
    this._saveConfig();
    const resolvedEdge = entry.id === this.getActiveAccountId() ? edgeState : null;
    return this._emit(resolvedEdge);
  }

  _requireAuthedEntry(accountId = null) {
    const explicitId = typeof accountId === "string" && accountId ? accountId : null;
    const targetId = explicitId ?? this.getActiveAccountId();
    const entry = targetId ? this._findEntry(targetId) : null;
    if (!targetId || !entry || !entry.token) {
      throw new Error("请先登录云端账号。");
    }
    return {
      targetId,
      entry,
      authedFetch: this.createAuthedFetch(this.fetchImpl, targetId),
    };
  }

  async _readJsonError(res, fallbackMessage) {
    const payload = await res.json().catch(() => ({}));
    const msg = payload?.error?.message || fallbackMessage;
    const err = new Error(msg);
    err.code = payload?.error?.code || undefined;
    err.status = res.status;
    return err;
  }

  async listAgents(options = {}, accountId = null) {
    const { targetId, entry, authedFetch } = this._requireAuthedEntry(accountId);
    const includeArchived = Boolean(options?.includeArchived);
    const qs = includeArchived ? "?includeArchived=true" : "";
    const res = await authedFetch(`${this.workspaceOrigin}/api/cloud/agents${qs}`, {
      method: "GET",
      credentials: "omit",
      redirect: "error",
    });
    if (!res.ok) {
      throw await this._readJsonError(res, `获取云端智能体列表失败（HTTP ${res.status}）`);
    }
    const data = await res.json();
    const agents = Array.isArray(data?.agents) ? data.agents : [];
    let dirty = false;
    if (typeof data?.defaultAgentId === "string" && data.defaultAgentId && entry.defaultAgentId !== data.defaultAgentId) {
      entry.defaultAgentId = data.defaultAgentId;
      dirty = true;
    }
    if (data?.quota && typeof data.quota === "object") {
      entry.quota = { ...data.quota };
      dirty = true;
    }
    const currentActive = this.getActiveAgentId(targetId);
    if (
      agents.length > 0 &&
      currentActive &&
      !agents.some((item) => item && item.agentId === currentActive)
    ) {
      const fallbackId =
        (typeof data?.defaultAgentId === "string" &&
          agents.some((item) => item && item.agentId === data.defaultAgentId) &&
          data.defaultAgentId) ||
        agents[0].agentId;
      if (fallbackId) {
        entry.activeAgentId = fallbackId;
        if (entry.account) {
          entry.account = { ...entry.account, workspaceAgentId: fallbackId };
        }
        dirty = true;
      }
    }
    if (dirty) {
      this._saveConfig();
      this._emit(targetId === this.getActiveAccountId() ? (this.getEdgeState?.() ?? null) : null);
    }
    return {
      agents,
      defaultAgentId: entry.defaultAgentId ?? data?.defaultAgentId ?? null,
      activeAgentId: this.getActiveAgentId(targetId),
      quota: entry.quota ? { ...entry.quota } : (data?.quota ?? null),
    };
  }

  async createAgent(input = {}, accountId = null) {
    const { targetId, entry, authedFetch } = this._requireAuthedEntry(accountId);
    const body = {};
    if (typeof input?.title === "string" && input.title.trim()) {
      body.title = input.title.trim();
    }
    if (typeof input?.customAgentId === "string" && input.customAgentId.trim()) {
      body.customAgentId = input.customAgentId.trim();
    }
    if (typeof input?.provider === "string" && input.provider.trim()) {
      body.provider = input.provider.trim();
    }
    if (typeof input?.region === "string" && input.region.trim()) {
      body.region = input.region.trim();
    }
    if (typeof input?.spec === "string" && input.spec.trim()) {
      body.spec = input.spec.trim();
    }
    const res = await authedFetch(`${this.workspaceOrigin}/api/cloud/agents`, {
      method: "POST",
      credentials: "omit",
      redirect: "error",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      throw await this._readJsonError(res, `创建云端智能体失败（HTTP ${res.status}）`);
    }
    const data = await res.json();
    if (data?.quota && typeof data.quota === "object") {
      entry.quota = { ...data.quota };
      this._saveConfig();
      this._emit(targetId === this.getActiveAccountId() ? (this.getEdgeState?.() ?? null) : null);
    }
    return data;
  }

  async updateAgent(agentId, patch = {}, accountId = null) {
    const normalized = typeof agentId === "string" ? agentId.trim() : "";
    if (!normalized) {
      throw new Error("无效的云端智能体 ID。");
    }
    const { targetId, entry, authedFetch } = this._requireAuthedEntry(accountId);
    const body = {};
    if (typeof patch?.title === "string") {
      body.title = patch.title.trim();
    }
    if (typeof patch?.setDefault === "boolean") {
      body.setDefault = patch.setDefault;
    }
    if (typeof patch?.archived === "boolean") {
      body.archived = patch.archived;
    }
    const res = await authedFetch(
      `${this.workspaceOrigin}/api/cloud/agents/${encodeURIComponent(normalized)}`,
      {
        method: "PATCH",
        credentials: "omit",
        redirect: "error",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      },
    );
    if (!res.ok) {
      throw await this._readJsonError(res, `更新云端智能体失败（HTTP ${res.status}）`);
    }
    const data = await res.json();
    if (patch?.setDefault === true) {
      entry.defaultAgentId = normalized;
      this._saveConfig();
      this._emit(targetId === this.getActiveAccountId() ? (this.getEdgeState?.() ?? null) : null);
    }
    return data;
  }

  async deleteAgent(agentId, accountId = null) {
    const normalized = typeof agentId === "string" ? agentId.trim() : "";
    if (!normalized) {
      throw new Error("无效的云端智能体 ID。");
    }
    const { targetId, entry, authedFetch } = this._requireAuthedEntry(accountId);
    const res = await authedFetch(
      `${this.workspaceOrigin}/api/cloud/agents/${encodeURIComponent(normalized)}`,
      {
        method: "DELETE",
        credentials: "omit",
        redirect: "error",
      },
    );
    if (!res.ok) {
      throw await this._readJsonError(res, `删除云端智能体失败（HTTP ${res.status}）`);
    }
    const data = await res.json();
    let dirty = false;
    if (typeof data?.defaultAgentId === "string" && data.defaultAgentId) {
      entry.defaultAgentId = data.defaultAgentId;
      dirty = true;
    }
    if (data?.quota && typeof data.quota === "object") {
      entry.quota = { ...data.quota };
      dirty = true;
    }
    if (entry.activeAgentId === normalized) {
      const nextActive = data?.defaultAgentId ?? entry.defaultAgentId ?? entry.id;
      entry.activeAgentId = nextActive;
      if (entry.account) {
        entry.account = { ...entry.account, workspaceAgentId: nextActive };
      }
      dirty = true;
    }
    if (dirty) {
      this._saveConfig();
      this._emit(targetId === this.getActiveAccountId() ? (this.getEdgeState?.() ?? null) : null);
    }
    return data;
  }

  async listIdentities(accountId = null) {
    const { authedFetch } = this._requireAuthedEntry(accountId);
    const res = await authedFetch(`${this.workspaceOrigin}/api/cloud/identities`, {
      method: "GET",
      credentials: "omit",
      redirect: "error",
    });
    if (!res.ok) {
      throw await this._readJsonError(res, `获取已绑定登录方式失败（HTTP ${res.status}）`);
    }
    return res.json();
  }

  async startBindIdentity(provider, accountId = null) {
    const seg = provider === "wechat_web" ? "wechat" : String(provider ?? "").trim();
    if (!seg) throw new Error("请指定要绑定的登录方式。");
    const { authedFetch } = this._requireAuthedEntry(accountId);
    const res = await authedFetch(
      `${this.workspaceOrigin}/api/cloud/identities/bind/${encodeURIComponent(seg)}/start`,
      {
        method: "POST",
        credentials: "omit",
        redirect: "error",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      },
    );
    if (!res.ok) {
      throw await this._readJsonError(res, `发起绑定失败（HTTP ${res.status}）`);
    }
    const data = await res.json();
    const authorizeUrl = validateAuthorizeUrl(data.authorize_url);
    await this.openExternal(authorizeUrl);
    return { authorizeUrl, provider: data.provider ?? seg };
  }

  async sendBindEmailOtp(email, accountId = null) {
    const { authedFetch } = this._requireAuthedEntry(accountId);
    const res = await authedFetch(
      `${this.workspaceOrigin}/api/cloud/identities/bind/email/send`,
      {
        method: "POST",
        credentials: "omit",
        redirect: "error",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: String(email ?? "").trim() }),
      },
    );
    if (!res.ok) {
      throw await this._readJsonError(res, `发送验证码失败（HTTP ${res.status}）`);
    }
    return res.json();
  }

  async verifyBindEmailOtp(email, code, accountId = null) {
    const { targetId, authedFetch } = this._requireAuthedEntry(accountId);
    const res = await authedFetch(
      `${this.workspaceOrigin}/api/cloud/identities/bind/email/verify`,
      {
        method: "POST",
        credentials: "omit",
        redirect: "error",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email: String(email ?? "").trim(),
          code: String(code ?? "").trim(),
        }),
      },
    );
    if (!res.ok) {
      throw await this._readJsonError(res, `验证绑定邮箱失败（HTTP ${res.status}）`);
    }
    const data = await res.json();
    await this.refreshAccount(null, targetId).catch(() => {});
    return data;
  }

  async unlinkIdentity(provider, subject, accountId = null) {
    const seg = provider === "wechat_web" ? "wechat" : String(provider ?? "").trim();
    const { targetId, authedFetch } = this._requireAuthedEntry(accountId);
    const res = await authedFetch(
      `${this.workspaceOrigin}/api/cloud/identities/${encodeURIComponent(seg)}`,
      {
        method: "DELETE",
        credentials: "omit",
        redirect: "error",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ subject: String(subject ?? "").trim() }),
      },
    );
    if (!res.ok) {
      throw await this._readJsonError(res, `解绑登录方式失败（HTTP ${res.status}）`);
    }
    const data = await res.json();
    await this.refreshAccount(null, targetId).catch(() => {});
    return data;
  }

  async redeemInvite(code, accountId = null) {
    const targetId =
      typeof accountId === "string" && accountId
        ? accountId
        : this.getActiveAccountId();
    if (!targetId || !this.getToken(targetId)) {
      throw new Error("请先登录云端账号。");
    }
    const trimmed = String(code ?? "").trim();
    if (!trimmed) {
      throw new Error("请输入内测邀请码。");
    }
    const authedFetch = this.createAuthedFetch(this.fetchImpl, targetId);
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
    const edgeArg =
      targetId === this.getActiveAccountId()
        ? (this.getEdgeState?.() ?? null)
        : null;
    return this.refreshAccount(edgeArg, targetId);
  }

  async logout(accountId = null) {
    const explicitId = typeof accountId === "string" && accountId ? accountId : null;
    const targetId = explicitId ?? this.getActiveAccountId();
    const targetEntry = targetId ? this._findEntry(targetId) : null;
    if (!targetEntry) {
      if (!explicitId) {
        this.cancelLogin({ silent: true });
        this._restoreCloudOnLogin = false;
        this.persisted.activeAccountId = null;
        this.lastError = null;
        if (!this.lockedToArgs) {
          this.persisted.mode = "local";
        }
        this._saveConfig();
        return this._emit();
      }
      return this.getState();
    }

    const isRemovingActive = targetId === this.getActiveAccountId();
    if (isRemovingActive) {
      this.cancelLogin({ silent: true });
    }

    const oldToken = targetEntry.token;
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

    this._removeAccountEntry(targetId);
    if (isRemovingActive) {
      this._restoreCloudOnLogin = false;
      const nextActive = this.accounts[0] ?? null;
      this.persisted.activeAccountId = nextActive?.id ?? null;
      this.persisted.edge = nextActive
        ? { ...nextActive.edge }
        : this._defaultEdgeConfig();
      if (!this.lockedToArgs) {
        this.persisted.mode = "local";
      }
    }
    this.lastError = null;
    this._saveConfig();
    return this._emit();
  }
}

module.exports = {
  CloudSessionManager,
  DEFAULT_CLOUD_API_ORIGIN,
  DEFAULT_WORKSPACE_ORIGIN,
  MAX_ACCOUNTS,
  normalizeOrigin,
  validateAuthorizeUrl,
};
