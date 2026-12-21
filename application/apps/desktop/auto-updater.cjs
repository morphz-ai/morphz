const DEFAULT_UPDATE_BASE_URL = "https://dl.morphz.ai";
const DEFAULT_INITIAL_CHECK_DELAY_MS = 15_000;
const DEFAULT_CHECK_INTERVAL_MS = 6 * 60 * 60_000;

function isAllowedFeedUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || "").trim());
  } catch {
    return false;
  }
  if (parsed.protocol === "https:") return true;
  if (
    parsed.protocol === "http:" &&
    (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost")
  ) {
    return true;
  }
  return false;
}

function resolveDesktopUpdateFeedUrl({
  platform = process.platform,
  arch = process.arch,
  baseUrl = DEFAULT_UPDATE_BASE_URL,
  explicitFeedUrl,
} = {}) {
  const trimmedExplicit =
    typeof explicitFeedUrl === "string" ? explicitFeedUrl.trim() : "";
  if (trimmedExplicit) {
    if (!isAllowedFeedUrl(trimmedExplicit)) {
      throw new Error("更新源地址必须使用 HTTPS。");
    }
    return trimmedExplicit;
  }
  if (platform !== "darwin") {
    return null;
  }
  const normalizedBase = String(baseUrl || DEFAULT_UPDATE_BASE_URL)
    .trim()
    .replace(/\/+$/u, "");
  if (!isAllowedFeedUrl(normalizedBase)) {
    throw new Error("更新源域名必须使用 HTTPS。");
  }
  const normalizedArch = arch === "x64" ? "x64" : "arm64";
  return `${normalizedBase}/desktop/mac/${normalizedArch}/RELEASES.json`;
}

function friendlyUpdateError(error) {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "未知错误";
  if (!message.trim()) return "检查更新失败，请稍后重试。";
  if (message.includes("ERR_INTERNET_DISCONNECTED") || message.includes("ENOTFOUND")) {
    return "网络连接不可用，无法检查更新。";
  }
  if (message.includes("404") || message.includes("Not Found")) {
    return "暂未获取到更新清单，请稍后重试。";
  }
  if (message.includes("Could not get code signature")) {
    return "当前安装包缺少有效的发布签名，无法自动更新。";
  }
  return message;
}

class DesktopAutoUpdater {
  constructor({
    autoUpdater,
    currentVersion = "0.0.0",
    platform = process.platform,
    arch = process.arch,
    isPackaged = false,
    developmentBundle = false,
    env = process.env,
    baseUrl = DEFAULT_UPDATE_BASE_URL,
    prepareForQuit,
    onStateChange,
    initialCheckDelayMs = DEFAULT_INITIAL_CHECK_DELAY_MS,
    checkIntervalMs = DEFAULT_CHECK_INTERVAL_MS,
    setTimeoutFn = setTimeout,
    clearTimeoutFn = clearTimeout,
    setIntervalFn = setInterval,
    clearIntervalFn = clearInterval,
    now = () => new Date().toISOString(),
  } = {}) {
    this.autoUpdater = autoUpdater;
    this.prepareForQuit = prepareForQuit;
    this.onStateChange = onStateChange;
    this.initialCheckDelayMs = initialCheckDelayMs;
    this.checkIntervalMs = checkIntervalMs;
    this.setTimeoutFn = setTimeoutFn;
    this.clearTimeoutFn = clearTimeoutFn;
    this.setIntervalFn = setIntervalFn;
    this.clearIntervalFn = clearIntervalFn;
    this.now = now;

    this.started = false;
    this.disposed = false;
    this.initialTimer = null;
    this.periodicTimer = null;
    this.boundListeners = [];
    this.manualCheckPending = false;

    const explicitFeedUrl = env?.MORPHZ_DESKTOP_UPDATE_FEED_URL;
    const disabledByEnv = env?.MORPHZ_DESKTOP_AUTO_UPDATE === "0";
    let disabledReason = null;
    let feedUrl = null;
    if (platform !== "darwin") {
      disabledReason = "unsupported_platform";
    } else if (!isPackaged || developmentBundle) {
      disabledReason = "development_build";
    } else if (disabledByEnv) {
      disabledReason = "disabled_by_env";
    } else if (!autoUpdater) {
      disabledReason = "updater_unavailable";
    } else {
      try {
        feedUrl = resolveDesktopUpdateFeedUrl({
          platform,
          arch,
          baseUrl: env?.MORPHZ_DESKTOP_UPDATE_BASE_URL || baseUrl,
          explicitFeedUrl,
        });
      } catch (err) {
        disabledReason = "invalid_feed_url";
        this.initError = friendlyUpdateError(err);
      }
    }

    const enabled = disabledReason === null && Boolean(feedUrl);
    this.state = {
      supported: platform === "darwin",
      enabled,
      disabledReason,
      currentVersion: String(currentVersion || "0.0.0"),
      feedUrl,
      status: enabled ? "idle" : "disabled",
      availableVersion: null,
      releaseName: null,
      releaseNotes: null,
      releaseDate: null,
      lastCheckedAt: null,
      error: this.initError ?? null,
      installing: false,
    };
  }

  getState() {
    return { ...this.state };
  }

  setState(patch) {
    this.state = { ...this.state, ...patch };
    try {
      this.onStateChange?.(this.getState());
    } catch {
      // Never allow UI notification failures to interrupt update lifecycle.
    }
    return this.getState();
  }

  start() {
    if (this.disposed || this.started || !this.state.enabled) {
      return this.getState();
    }
    this.started = true;

    const on = (event, handler) => {
      this.autoUpdater.on(event, handler);
      this.boundListeners.push([event, handler]);
    };

    on("checking-for-update", () => {
      this.setState({
        status: "checking",
        error: null,
      });
    });

    on("update-available", () => {
      this.setState({
        status: "downloading",
        error: null,
        lastCheckedAt: this.now(),
      });
    });

    on("update-not-available", () => {
      this.manualCheckPending = false;
      this.setState({
        status: "up_to_date",
        availableVersion: null,
        releaseName: null,
        releaseNotes: null,
        releaseDate: null,
        lastCheckedAt: this.now(),
        error: null,
      });
    });

    on("update-downloaded", (_event, releaseNotes, releaseName, releaseDate) => {
      this.manualCheckPending = false;
      const versionMatch = /v?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/.exec(
        String(releaseName || ""),
      );
      this.setState({
        status: "ready",
        availableVersion: versionMatch ? versionMatch[1] : (releaseName || null),
        releaseName: releaseName ? String(releaseName) : null,
        releaseNotes: releaseNotes ? String(releaseNotes) : null,
        releaseDate:
          releaseDate instanceof Date
            ? releaseDate.toISOString()
            : releaseDate
              ? String(releaseDate)
              : null,
        lastCheckedAt: this.now(),
        error: null,
      });
    });

    on("error", (error) => {
      const wasManual = this.manualCheckPending;
      this.manualCheckPending = false;
      // Suppress transient background check errors unless user triggered check
      // or an update was already downloading.
      if (!wasManual && this.state.status === "checking") {
        this.setState({
          status: "idle",
          lastCheckedAt: this.now(),
          error: null,
        });
        return;
      }
      this.setState({
        status: "error",
        lastCheckedAt: this.now(),
        error: friendlyUpdateError(error),
        installing: false,
      });
    });

    try {
      this.autoUpdater.setFeedURL({
        url: this.state.feedUrl,
        serverType: "json",
      });
    } catch (error) {
      this.setState({
        status: "error",
        error: friendlyUpdateError(error),
      });
      return this.getState();
    }

    if (this.initialCheckDelayMs >= 0) {
      this.initialTimer = this.setTimeoutFn(() => {
        this.initialTimer = null;
        void this.checkForUpdates({ manual: false });
      }, this.initialCheckDelayMs);
      this.initialTimer?.unref?.();
    }

    if (this.checkIntervalMs > 0) {
      this.periodicTimer = this.setIntervalFn(() => {
        void this.checkForUpdates({ manual: false });
      }, this.checkIntervalMs);
      this.periodicTimer?.unref?.();
    }

    return this.getState();
  }

  async checkForUpdates({ manual = false } = {}) {
    if (this.disposed || !this.state.enabled) {
      return this.getState();
    }
    if (!this.started) {
      this.start();
    }
    if (
      this.state.status === "ready" ||
      this.state.status === "downloading" ||
      this.state.status === "checking" ||
      this.state.installing
    ) {
      return this.getState();
    }
    this.manualCheckPending = Boolean(manual);
    this.setState({
      status: "checking",
      error: null,
    });
    try {
      this.autoUpdater.checkForUpdates();
    } catch (error) {
      this.manualCheckPending = false;
      this.setState({
        status: "error",
        lastCheckedAt: this.now(),
        error: friendlyUpdateError(error),
      });
    }
    return this.getState();
  }

  async installUpdate() {
    if (this.disposed || !this.state.enabled) {
      return this.getState();
    }
    if (this.state.status !== "ready" || this.state.installing) {
      return this.getState();
    }
    this.setState({ installing: true, error: null });
    if (typeof this.prepareForQuit === "function") {
      let ok = false;
      try {
        ok = (await this.prepareForQuit()) !== false;
      } catch (error) {
        this.setState({
          installing: false,
          error: `无法安全退出本地服务，已取消重启更新：${friendlyUpdateError(error)}`,
        });
        return this.getState();
      }
      if (!ok) {
        this.setState({
          installing: false,
          error: "本地服务尚未完成保存或退出，已取消重启更新。",
        });
        return this.getState();
      }
    }
    try {
      this.autoUpdater.quitAndInstall();
    } catch (error) {
      this.setState({
        installing: false,
        status: "error",
        error: friendlyUpdateError(error),
      });
    }
    return this.getState();
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    if (this.initialTimer !== null) {
      this.clearTimeoutFn(this.initialTimer);
      this.initialTimer = null;
    }
    if (this.periodicTimer !== null) {
      this.clearIntervalFn(this.periodicTimer);
      this.periodicTimer = null;
    }
    for (const [event, handler] of this.boundListeners) {
      this.autoUpdater?.removeListener?.(event, handler);
    }
    this.boundListeners = [];
  }
}

module.exports = {
  DEFAULT_UPDATE_BASE_URL,
  resolveDesktopUpdateFeedUrl,
  DesktopAutoUpdater,
};
