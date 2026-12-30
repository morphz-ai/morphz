require("./stdio.cjs").protectStandardStreams();
const {
  normalizeApplicationEnvironment,
  desktopProfile,
  persistentPartition,
  shouldUseMockKeychain,
} = require("./configuration.cjs");
normalizeApplicationEnvironment();
const {
  app,
  BrowserWindow,
  Menu,
  dialog,
  session,
  ipcMain,
  systemPreferences,
  nativeTheme,
  screen,
  shell,
  protocol,
  nativeImage,
  powerMonitor,
  clipboard,
  ClipboardItem,
  safeStorage,
  autoUpdater,
} = require("electron");
const { basename, dirname, join, isAbsolute, resolve } = require("node:path");
const { tmpdir } = require("node:os");
const { existsSync, lstatSync, realpathSync, writeFileSync } = require("node:fs");
const { randomUUID } = require("node:crypto");
const {
  trustedMainURL,
  webPreferences,
  connectionFromArgs,
} = require("./security.cjs");
const { DesktopBrowser } = require("./browser.cjs");
const { MicrophoneGate } = require("./microphone.cjs");
const { DesktopCapture } = require("./capture.cjs");
const { RegionPicker } = require("./region-picker.cjs");
const {
  DesktopAppearance,
  windowAppearanceOptions,
} = require("./appearance.cjs");
const { rendererURL } = require("./development.cjs");
const { registerApplicationBridge } = require("./application-bridge.cjs");
const {
  airGappedPartitionName,
  configureAirGappedSession,
  createControlledDesktopProxy,
  guardAirGappedWebContents,
} = require("./airgapped-partition.cjs");
const { registerWritingBridge } = require("./writing-bridge.cjs");
const {
  createComposerFileSelections,
  registerComposerFiles,
} = require("./composer-files.cjs");
const { createDesktopRuntimeRequest } = require("./runtime-network.cjs");
const { createScriptExportSaver } = require("./script-export.cjs");
const { createMessageImageOutput } = require("./message-images.cjs");
const { createLocalAgentIntegrations } = require("./local-agent-integrations.cjs");
const {
  expandHomePath,
  createLocalFileOpener,
  createFileLinkMenu,
  createSessionFileOpener,
} = require("./local-file-links.cjs");
const {
  PREVIEW_SCHEME,
  createLocalHtmlPreviewBroker,
} = require("./local-html-preview.cjs");
const { registerFileDownloads } = require("./file-downloads.cjs");
const { registerDesktopShutdown } = require("./shutdown.cjs");
const { DesktopAutoUpdater } = require("./auto-updater.cjs");
const { prepareNativeQuitGuard } = require("./native-quit-guard.cjs");
const { CloudSessionManager } = require("./cloud-session.cjs");
const { CloudEdgeManager } = require("./cloud-edge-manager.cjs");
const { LocalAgentUploadManager } = require("./local-agent-uploader.cjs");
const {
  LocalEdgeRelayManager,
  buildLocalEdgeServerUrl,
} = require("./local-edge-relay.cjs");
const { LocalMobileBridgeManager } = require("./local-mobile-bridge.cjs");
const {
  ManagedRuntimeManager,
  devRuntimeBinaryCandidates,
} = require("./managed-runtime.cjs");
const {
  restorePath,
  emptyPage,
  legacyOrigins,
  collectLegacyPreferences,
  restorePreferences,
  readOwnerApproval,
} = require("./preferences.cjs");
const {
  failurePath,
  failurePage,
  errorSummary,
} = require("./startup-page.cjs");
const { prepareApplicationModules } = require("./startup-modules.cjs");
const appPackageMeta = app.isPackaged
  ? require(join(app.getAppPath(), "package.json"))
  : null;
const developmentBundle = appPackageMeta?.morphzDevelopmentBundle === true;
if (
  shouldUseMockKeychain({
    platform: process.platform,
    isPackaged: app.isPackaged,
    packageMeta: appPackageMeta,
    env: process.env,
  })
) {
  app.commandLine?.appendSwitch?.("use-mock-keychain");
}
app.setName("Morphz");
app.enableSandbox();
protocol.registerSchemesAsPrivileged([
  {
    scheme: "morphz",
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
  {
    scheme: PREVIEW_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true,
    },
  },
]);
const profilePath = desktopProfile(app.getPath("appData"));
// Capture this before Electron creates the profile/partition or singleton lock.
// A new profile has no old origin storage to recover. Existing paths (including
// links) retain the complete authenticated recovery flow; other I/O errors fail.
const profileWasPresent =
  lstatSync(profilePath, { throwIfNoEntry: false }) !== undefined;
app.setPath("userData", profilePath);
const appPartition = persistentPartition(app.getPath("userData"), "app");
if (!app.requestSingleInstanceLock()) app.quit();
else {
  const startupModules = prepareApplicationModules();
  let window;
  let windowStartup;
  let windowReady = false;
  let applicationWindowCreated = false;
  let startupFailure = "";
  let browser;
  let appearance;
  let host;
  let pendingLocalHost = null;
  let application;
  let connection;
  let cloudSession;
  let cloudEdgeManager;
  let localAgentUploader;
  let localEdgeRelay;
  let localMobileBridge;
  let managedRuntime;
  let desktopUpdater;
  let desktopShutdown;
  let preferences;
  let scriptExports;
  let messageImages;
  const localAgentIntegrations = createLocalAgentIntegrations({
    appRoot: resolve(__dirname, "..", ".."),
  });
  localAgentIntegrations.syncInstalledSidecars();

  function createSwitchableConnection(initialTarget) {
    let target = initialTarget;
    return {
      current: () => target,
      replace: (next) => {
        target = next;
      },
      call: (...args) => target.call(...args),
      invoke: (...args) => target.invoke(...args),
      cancel: (...args) => target.cancel(...args),
      observe: (...args) => target.observe(...args),
      unobserve: (...args) => target.unobserve(...args),
      observeBrowser: (...args) => target.observeBrowser(...args),
      resource: (...args) => target.resource(...args),
      readerOriginalMetadata: (...args) => target.readerOriginalMetadata(...args),
      readerOriginalRange: (...args) => target.readerOriginalRange(...args),
      cognitiveAppViewResource: (...args) =>
        target.cognitiveAppViewResource(...args),
      cognitiveAppDocumentResource: (...args) =>
        target.cognitiveAppDocumentResource(...args),
      cognitiveAppAssetResource: (...args) =>
        target.cognitiveAppAssetResource?.(...args),
      cognitiveAppBlobUpload: (...args) =>
        target.cognitiveAppBlobUpload?.(...args),
      cognitiveAppBlobOpenReader: (...args) =>
        target.cognitiveAppBlobOpenReader?.(...args),
      invalidate: () => target.invalidate(),
      close: () => target.close(),
      assertPersonalGeneration: (generation) =>
        target.assertPersonalGeneration?.(generation),
    };
  }
  app.on("web-contents-created", (_event, contents) =>
    browser?.created(contents),
  );
  function requireMain(event) {
    if (
      !window ||
      event.sender !== window.webContents ||
      event.senderFrame !== event.sender.mainFrame ||
      !trustedMainURL(event.senderFrame.url, uiURL)
    )
      throw new Error("请求不来自受信任的应用主窗口。");
  }
  const hot = process.argv.includes("--hot");
  let uiURL = "morphz://app";
  let microphone;
  const regionPicker = new RegionPicker({ BrowserWindow, screen, ipcMain });
  const capture = new DesktopCapture({
    chooseRegion: (signal) => regionPicker.select(signal),
    getWindow: () => window,
  });
  let microphoneRequest = 0;
  ipcMain.handle("computer:picture", (event) => {
    requireMain(event);
    return require("./computer-picture.cjs").armPicture(event.sender);
  });
  ipcMain.handle("collaborators:discover-tools", (event) => {
    requireMain(event);
    return localAgentIntegrations.discover();
  });
  ipcMain.handle("collaborators:connect-tool", (event, request) => {
    requireMain(event);
    return localAgentIntegrations.connect(request);
  });
  ipcMain.handle("collaborators:disconnect-tool", (event, request) => {
    requireMain(event);
    return localAgentIntegrations.disconnect(request);
  });
  function createWindow() {
    if (window && !window.isDestroyed()) return windowStartup;
    // Set translucency before Electron creates the native/compositor surfaces.
    // Converting an opaque window later can leave stale sidebar tiles behind.
    const appearanceOptions = windowAppearanceOptions(nativeTheme);
    const welcomePending =
      typeof cloudSession !== "undefined" &&
      Boolean(cloudSession?.isWelcomePending?.());
    window = new BrowserWindow({
      title: "Morphz",
      width: 1380,
      height: 920,
      minWidth: 760,
      minHeight: 540,
      ...(process.platform === "darwin"
        ? {
            titleBarStyle: "hiddenInset",
            // Native button origins use device-independent pixels, not CSS
            // zoom. Fit the cluster inside the compact sidebar with breathing
            // room before its divider and resize hit area.
            trafficLightPosition: { x: 8, y: 16 },
          }
        : {}),
      ...appearanceOptions,
      show: false,
      webPreferences: {
        ...webPreferences,
        // Only DesktopBrowser's pre-authorized isolated guest is attachable.
        webviewTag: true,
        preload: join(__dirname, "preload.cjs"),
        partition: appPartition,
        additionalArguments: [
          "--morphz-application-bridge",
          ...(welcomePending ? ["--morphz-welcome-pending"] : []),
        ],
      },
    });
    const createdWindow = window;
    applicationWindowCreated = true;
    const isCurrent = () =>
      window === createdWindow && !createdWindow.isDestroyed();
    windowReady = false;
    appearance = new DesktopAppearance(
      window,
      nativeTheme,
      process.platform,
      appearanceOptions,
    );
    const closePicture = require("./computer-picture.cjs").computerPictureHost(
      window,
      uiURL,
    );
    browser = new DesktopBrowser(
      createdWindow,
      uiURL,
      (input, init) =>
        createdWindow.webContents.session.fetch(input, {
          ...init,
          credentials: "include",
        }),
      application,
    );
    const createdBrowser = browser;
    // Reloading/crashing the trusted renderer must end its native capabilities.
    // React cleanup cannot run reliably when the renderer is replaced.
    const releaseRenderer = () => {
      if (!isCurrent()) return;
      closePicture();
      microphoneRequest++;
      microphone.cancel();
      capture.cancel();
      scriptExports?.invalidate();
      messageImages?.invalidate();
      application.invalidate();
      // Revoke browser access on the fresh connection; invalidating afterward
      // would abort the asynchronous exchange that clears the broker grant.
      createdBrowser.close();
    };
    window.webContents.on("did-start-navigation", (details) => {
      if (details.isMainFrame && !details.isInPlace) releaseRenderer();
    });
    window.webContents.on("render-process-gone", releaseRenderer);
    window.on("close", () => {
      if (!isCurrent()) return;
      microphoneRequest++;
      microphone.cancel();
      capture.cancel();
      scriptExports?.invalidate();
      messageImages?.invalidate();
      application.invalidate();
      createdBrowser.stop();
    });
    window.on("closed", () => {
      if (window !== createdWindow) return;
      browser = null;
      appearance = null;
      window = null;
      windowReady = false;
      windowStartup = undefined;
    });
    window.webContents.on("will-navigate", (event, destination) => {
      if (!trustedMainURL(destination, uiURL)) event.preventDefault();
    });
    window.webContents.on("will-redirect", (event, destination) => {
      if (!trustedMainURL(destination, uiURL)) event.preventDefault();
    });
    window.webContents.on("will-attach-webview", (event, preferences, params) =>
      createdBrowser.willAttach(event, preferences, params),
    );
    window.webContents.on("did-attach-webview", (_event, contents) =>
      createdBrowser.didAttach(contents),
    );
    const appSession = session.fromPartition(appPartition);
    appSession.setPermissionRequestHandler(
      (contents, permission, callback, details) =>
        callback(
          microphone.request(
            contents === window?.webContents && window?.isFocused(),
            permission,
            details,
          ),
        ),
    );
    // Always go through the one-use request gate, including after a previous recording.
    appSession.setPermissionCheckHandler(() => false);
    windowStartup = (async () => {
      let phase = "preferences";
      try {
        if (!hot && preferences) {
          const restored = await restorePreferences(createdWindow, preferences);
          if (!isCurrent()) return;
          writeFileSync(
            join(app.getPath("userData"), "embedded-preferences-recovery.json"),
            JSON.stringify({
              ...restored,
              scope: preferences.prefix,
              restoredAt: new Date().toISOString(),
            }),
            { mode: 0o600 },
          );
        }
        phase = "main-page";
        let waitForVisualReady = Promise.resolve();
        let startVisualReadyTimeout = () => {};
        let cancelVisualReadyWait = () => {};
        if (welcomePending && typeof ipcMain !== "undefined") {
          const loadStartedAt = Date.now();
          let loadDoneAt = null;
          waitForVisualReady = new Promise((resolveReady) => {
            let settled = false;
            let timer;
            const cleanup = () => {
              if (timer) clearTimeout(timer);
              ipcMain.removeListener("desktop:startup-ready", onReady);
              createdWindow.removeListener?.("closed", onClosed);
            };
            const finish = (reason = "timeout") => {
              if (settled) return;
              settled = true;
              cleanup();
              if (process?.env?.MORPHZ_LOG_STARTUP_TIMING === "1") {
                const finishedAt = Date.now();
                const resolvedLoadDoneAt = loadDoneAt ?? finishedAt;
                console.log(
                  `[startup-timing] reason=${reason} ms=${finishedAt - loadStartedAt} loadMs=${resolvedLoadDoneAt - loadStartedAt} renderMs=${Math.max(0, finishedAt - resolvedLoadDoneAt)}`,
                );
              }
              resolveReady();
            };
            const onReady = (event) => {
              const contents = createdWindow.webContents;
              if (
                !isCurrent() ||
                event.sender !== contents ||
                event.senderFrame !== contents.mainFrame ||
                !trustedMainURL(event.senderFrame.url, uiURL)
              ) {
                return;
              }
              finish("signal");
            };
            const onClosed = () => finish("closed");
            startVisualReadyTimeout = () => {
              if (loadDoneAt === null) loadDoneAt = Date.now();
              if (settled || timer) return;
              timer = setTimeout(() => finish("timeout"), 2500);
            };
            cancelVisualReadyWait = () => {
              if (settled) return;
              settled = true;
              cleanup();
              resolveReady();
            };
            ipcMain.on("desktop:startup-ready", onReady);
            createdWindow.once("closed", onClosed);
          });
        }
        try {
          await createdWindow.loadURL(uiURL + "/");
        } catch (loadError) {
          cancelVisualReadyWait();
          throw loadError;
        }
        if (!isCurrent()) {
          cancelVisualReadyWait();
          return;
        }
        if (!trustedMainURL(createdWindow.webContents.getURL(), uiURL)) {
          cancelVisualReadyWait();
          throw new Error("正式界面未进入受信任的主页面。");
        }
        startVisualReadyTimeout();
        await waitForVisualReady;
        if (!isCurrent()) return;
        // The migration page is implementation detail, never a Back destination.
        // This affects only this main frame, not browser guests or stored data.
        createdWindow.webContents.navigationHistory.clear();
        windowReady = true;
        createdWindow.show();
      } catch (error) {
        if (!isCurrent()) return;
        startupFailure = errorSummary(error);
        try {
          writeFileSync(
            join(app.getPath("userData"), "desktop-startup-failure.json"),
            JSON.stringify({
              phase,
              message: startupFailure,
              at: new Date().toISOString(),
            }),
            { mode: 0o600 },
          );
        } catch {}
        try {
          await createdWindow.loadURL("morphz://app" + failurePath);
          if (!isCurrent()) return;
          createdWindow.webContents.navigationHistory.clear();
          windowReady = true;
          createdWindow.show();
        } catch (failureError) {
          if (!isCurrent()) return;
          await dialog.showMessageBox(createdWindow, {
            type: "error",
            title: "Morphz 界面未能加载",
            message:
              "界面恢复页也未能载入。请重新打开 Morphz。数据和设置未重置。",
            detail: errorSummary(failureError),
          });
          if (isCurrent()) createdWindow.close();
        }
      }
    })();
    return windowStartup;
  }
  app
    .whenReady()
    .then(async () => {
      const prepared = await startupModules;
      if ("error" in prepared) throw prepared.error;
      const [
        { dataDirectory },
        { openEmbeddedApplication, embeddedResources },
      ] = prepared.modules;
      const appSession = session.fromPartition(appPartition);
      const argsConnection = connectionFromArgs(process.argv, dataDirectory);
      const lockedToRemoteCenter = argsConnection.mode === "remote";
      const localDirectory =
        argsConnection.mode === "local" ? argsConnection.directory : null;

      if (hot) {
        if (argsConnection.mode !== "remote")
          throw new Error(
            "显式热更新需要 --center 开发服务；本机内嵌模式使用打包界面。",
          );
        uiURL = rendererURL(
          argsConnection.url,
          true,
          app.isPackaged && !developmentBundle,
        );
      }
      microphone = new MicrophoneGate(uiURL);
      // Register once per partition, including after closing and reopening the window.
      registerFileDownloads(appSession, () => window, uiURL, dialog);

      const pushCloudState = (snapshot) => {
        if (!window || window.isDestroyed()) return;
        try {
          if (!trustedMainURL(window.webContents.getURL(), uiURL)) return;
          window.webContents.send("cloud:changed", snapshot);
        } catch {}
      };

      cloudSession = new CloudSessionManager({
        userDataDir: app.getPath("userData"),
        safeStorage,
        lockedToArgs: lockedToRemoteCenter,
        isFreshInstall: !profileWasPresent,
        openExternal: async (href) => {
          const parsed = new URL(href);
          if (!["https:", "http:"].includes(parsed.protocol))
            throw new Error("登录地址协议无效。");
          await shell.openExternal(parsed.href);
        },
        getEdgeState: () => cloudEdgeManager?.getEdgeState() ?? null,
        onStateChanged: (snapshot) => pushCloudState(snapshot),
      });

      const pushLocalEdgeState = (snapshot) => {
        if (!window || window.isDestroyed()) return;
        try {
          if (!trustedMainURL(window.webContents.getURL(), uiURL)) return;
          window.webContents.send("local-edge:changed", snapshot);
        } catch {}
      };
      const pushLocalMobileState = (snapshot) => {
        if (!window || window.isDestroyed()) return;
        try {
          if (!trustedMainURL(window.webContents.getURL(), uiURL)) return;
          window.webContents.send("local-mobile:changed", snapshot);
        } catch {}
      };
      const pushLocalMobilePaired = (payload) => {
        if (!window || window.isDestroyed()) return;
        try {
          if (!trustedMainURL(window.webContents.getURL(), uiURL)) return;
          window.webContents.send("local-mobile:paired", payload);
        } catch {}
      };

      cloudEdgeManager = new CloudEdgeManager({
        session: cloudSession,
        dialog,
        onStateChanged: (edgeState) => {
          pushCloudState(cloudSession.getState(edgeState));
        },
      });
      localEdgeRelay =
        !lockedToRemoteCenter && localDirectory
          ? new LocalEdgeRelayManager({
              directory: localDirectory,
              getRuntimeUrl: () => host?.localRuntimeUrl?.() ?? null,
              onStateChanged: (snapshot) => pushLocalEdgeState(snapshot),
            })
          : null;
      localMobileBridge =
        !lockedToRemoteCenter && localDirectory
          ? new LocalMobileBridgeManager({
              directory: localDirectory,
              getLocalApiUrl: () => host?.localApiUrl?.() ?? null,
              getLocalRuntimeUrl: () => host?.localRuntimeUrl?.() ?? null,
              createEdgePairingCode: (access, expiresInSeconds) =>
                host?.createLocalEdgePairingCode?.(access, expiresInSeconds) ?? null,
              resolveBearerAccess: (token) =>
                host?.resolveBearerAccess?.(token) ?? null,
              ensureLocalWebProxy: () => {
                if (!host || typeof host.ensureLocalWebProxy !== "function") {
                  throw new Error("当前桌面版本暂不支持局域网浏览器访问。");
                }
                return host.ensureLocalWebProxy(join(__dirname, "../../dist/web"));
              },
              closeLocalWebProxy: () => host?.closeLocalWebProxy?.(),
              issueToken: async ({ access, collaboratorId, name }) => {
                if (!host || typeof host.createApiTokenForAccess !== "function") {
                  throw new Error("当前桌面版本暂不支持签发手机令牌。");
                }
                const issued = await host.createApiTokenForAccess(access, {
                  name,
                  ...(collaboratorId ? { collaboratorId } : {}),
                });
                let collaboratorPrincipalId = null;
                if (collaboratorId && typeof host.listCollaboratorsForAccess === "function") {
                  try {
                    const page = await host.listCollaboratorsForAccess(access, { limit: 100 });
                    const items = Array.isArray(page?.items) ? page.items : [];
                    const found = items.find((c) => (c.id ?? c.collaborator_id) === collaboratorId);
                    collaboratorPrincipalId = found?.principalId ?? found?.principal_id ?? null;
                  } catch {}
                }
                return { ...issued, collaboratorPrincipalId };
              },
              onStateChanged: (snapshot) => pushLocalMobileState(snapshot),
              onPaired: (payload) => pushLocalMobilePaired(payload),
            })
          : null;
      managedRuntime = new ManagedRuntimeManager({
        resourcesPath: process.resourcesPath,
        env: process.env,
        binaryCandidates:
          !app.isPackaged || developmentBundle
            ? devRuntimeBinaryCandidates(
                resolve(__dirname, "../../.."),
                process.platform,
              )
            : undefined,
      });
      const pushUpdaterState = (snapshot) => {
        if (!window || window.isDestroyed()) return;
        try {
          if (!trustedMainURL(window.webContents.getURL(), uiURL)) return;
          window.webContents.send("updater:changed", snapshot);
        } catch {}
      };
      desktopUpdater = new DesktopAutoUpdater({
        autoUpdater,
        currentVersion: appPackageMeta?.version || app.getVersion(),
        platform: process.platform,
        arch: process.arch,
        isPackaged: app.isPackaged,
        developmentBundle,
        env: process.env,
        prepareForQuit: () => desktopShutdown?.prepareForQuit?.() ?? true,
        onStateChange: (snapshot) => pushUpdaterState(snapshot),
      });
      ipcMain.handle("updater:state", (event) => {
        requireMain(event);
        return desktopUpdater.getState();
      });
      ipcMain.handle("updater:check", (event) => {
        requireMain(event);
        return desktopUpdater.checkForUpdates({ manual: true });
      });
      ipcMain.handle("updater:install", (event) => {
        requireMain(event);
        return desktopUpdater.installUpdate();
      });

      const onPowerResume = async () => {
        if (connection?.mode !== "cloud") return;
        await cloudSession?.handleSystemResume?.();
        await cloudEdgeManager?.handleSystemResume?.();
      };
      const offCloudEdgeSession = cloudSession.subscribe((snapshot) => {
        if (!snapshot.hasSession) {
          void cloudEdgeManager?.reconcile().catch(() => {});
        }
      });
      powerMonitor?.on?.("resume", onPowerResume);
      app.once?.("before-quit", () => {
        powerMonitor?.removeListener?.("resume", onPowerResume);
        offCloudEdgeSession?.();
      });

      const { messageAttachmentSizeIssue } =
        await import("../../dist/service/packages/core/src/message-attachment-policy.js");
      const { composerFileLimit } =
        await import("../../dist/service/packages/core/src/execution-files.js");
      const composerSelections = createComposerFileSelections(
        profilePath,
        composerFileLimit,
        messageAttachmentSizeIssue,
      );
      const openLocalHost = async (directory) => {
        const { createReadingOcrEngine } = require("./reader-ocr.cjs");
        const ocrResources = embeddedResources(
          join(__dirname, "../../dist/web"),
          {
            resource() {
              throw new Error("OCR cannot read application resources");
            },
          },
        );
        const opened = await openEmbeddedApplication(
          directory,
          app.getPath("userData"),
          async (name) => {
            for (const origin of legacyOrigins(process.argv)) {
              const cookies = await appSession.cookies.get({
                url: origin,
                name,
              });
              if (cookies.length === 1) return `${name}=${cookies[0].value}`;
            }
          },
          createReadingOcrEngine({
            BrowserWindow,
            session,
            ipcMain,
            resources: ocrResources,
          }),
          createDesktopRuntimeRequest(
            session.fromPartition("morphz-runtime-network", { cache: false }),
          ),
          composerSelections.verifyTaskDirectory,
          (centerId, principalId) =>
            readOwnerApproval({ BrowserWindow, appSession, window, centerId, principalId }),
        );
        const { BrowserTasks } = require("./browser-tasks.cjs");
        opened.browserTasks.bind(
          new BrowserTasks(
            () => opened.connection.call("platform.bootstrap", undefined, {
              signal: AbortSignal.timeout(4000),
            }),
            uiURL,
          ),
        );
        return opened;
      };

      const openLocalRuntimeHost = async (
        directory,
        { waitForRuntime = true } = {},
      ) => {
        const preparedRuntime = await managedRuntime.prepare(directory);
        const opened = await openLocalHost(directory);
        if (preparedRuntime.managed) {
          await managedRuntime.startPrepared(preparedRuntime, opened.personalRuntimeNamespace).catch(() => {});
          if (waitForRuntime) {
            await managedRuntime.whenReady({ timeoutMs: 4000 });
          }
        }
        return opened;
      };
      const ensureLocalHost = ({ waitForRuntime = true } = {}) => {
        if (host) return Promise.resolve(host);
        if (pendingLocalHost) return pendingLocalHost;
        pendingLocalHost = openLocalRuntimeHost(localDirectory, {
          waitForRuntime,
        })
          .then((opened) => {
            host = opened;
            return opened;
          })
          .finally(() => {
            pendingLocalHost = null;
          });
        return pendingLocalHost;
      };

      const createRemoteConnection = async (origin, requestFetch) => {
        const { RemoteApplicationConnection } =
          await import("../../dist/service/apps/desktop/remote-host.js");
        return new RemoteApplicationConnection(origin, requestFetch);
      };

      const sessionFetch = (input, init) =>
        appSession.fetch(input, { ...init, credentials: "include" });

      const cloudNetworkSession = session.fromPartition("morphz-cloud-network", {
        cache: false,
      });
      const cloudFetch = (input, init) =>
        cloudNetworkSession.fetch(input, {
          ...init,
          credentials: "omit",
          cache: "no-store",
          bypassCustomProtocolHandlers: true,
        });

      const pushUploadState = (snapshot) => {
        if (!window || window.isDestroyed()) return;
        try {
          if (!trustedMainURL(window.webContents.getURL(), uiURL)) return;
          window.webContents.send("cloud:upload-changed", snapshot);
        } catch {}
      };
      localAgentUploader = new LocalAgentUploadManager({
        dataDir: localDirectory || dirname(profilePath),
        cloudSession,
        fetchImpl: cloudFetch,
        directFetch: cloudFetch,
        onStateChanged: (snapshot) => pushUploadState(snapshot),
      });

      const clearWorkspaceOriginCookies = async (origin) => {
        if (!origin || !appSession?.cookies) return;
        try {
          const parsed = new URL(origin);
          const cookies = await appSession.cookies.get({ url: origin });
          await Promise.all(
            cookies.map((cookie) => {
              const domain = String(cookie.domain || "").replace(/^\./u, "");
              const cookieUrl = `${parsed.protocol}//${domain || parsed.host}${cookie.path || "/"}`;
              return appSession.cookies.remove(cookieUrl, cookie.name).catch(() => {});
            }),
          );
          await appSession.cookies.flushStore?.();
        } catch {}
      };

      let activeCloudAccountId = null;
      let initialTarget;
      if (lockedToRemoteCenter) {
        connection = argsConnection;
        initialTarget = await createRemoteConnection(
          connection.url,
          sessionFetch,
        );
      } else if (cloudSession.shouldBootCloud()) {
        activeCloudAccountId = cloudSession.getActiveAccountId();
        connection = { mode: "cloud", url: cloudSession.workspaceOrigin };
        initialTarget = await createRemoteConnection(
          cloudSession.workspaceOrigin,
          cloudSession.createAuthedFetch(cloudFetch, activeCloudAccountId),
        );
        if (
          localDirectory &&
          existsSync(join(localDirectory, "platform.sqlite"))
        ) {
          void ensureLocalHost({ waitForRuntime: false })
            .then(() => {
              void localEdgeRelay?.reconcile().catch(() => {});
              void localMobileBridge?.reconcile().catch(() => {});
            })
            .catch((error) => {
              console.warn(
                `本机后台工作区服务启动失败：${error instanceof Error ? error.message : String(error)}`,
              );
            });
        }
      } else {
        connection = { mode: "local", directory: localDirectory };
        const openedHost = await ensureLocalHost({
          waitForRuntime: !cloudSession.isWelcomePending(),
        });
        await localEdgeRelay?.reconcile().catch(() => {});
        await localMobileBridge?.reconcile().catch(() => {});
        initialTarget = openedHost.connection;
      }

      // A new managed Runtime receives its default in its own fresh config.
      // Connecting an existing Runtime never grants an implicit model write.
      application = createSwitchableConnection(initialTarget);

      let modeSwitchQueue = Promise.resolve();
      const runModeSwitch = (task) => {
        const run = modeSwitchQueue.then(task, task);
        modeSwitchQueue = run.catch(() => {});
        return run;
      };

      const activateMode = (targetMode, { reload = true, accountId = null } = {}) =>
        runModeSwitch(async () => {
          if (lockedToRemoteCenter) {
            throw new Error("当前由启动参数指定远端服务，无法切换模式。");
          }
          if (targetMode !== "local" && targetMode !== "cloud") {
            throw new Error("无效的工作空间模式。");
          }
          const targetAccountId =
            targetMode === "cloud"
              ? (typeof accountId === "string" && accountId
                  ? accountId
                  : cloudSession.getActiveAccountId())
              : null;
          if (
            targetMode === "cloud" &&
            (!targetAccountId || !cloudSession.getToken(targetAccountId))
          ) {
            throw new Error("请先登录云端账号后再切换到云端工作空间。");
          }
          if (
            targetMode === "cloud" &&
            cloudSession.getAccount(targetAccountId)?.inviteRequired
          ) {
            throw new Error("当前账号尚未完成内测激活，请先填写邀请码。");
          }

          browser?.close();
          scriptExports?.invalidate();
          messageImages?.invalidate();
          application.invalidate();

          const previousTarget = application.current();

          if (targetMode === "cloud") {
            await cloudEdgeManager.stopForAccountSwitch();
            const nextRemote = await createRemoteConnection(
              cloudSession.workspaceOrigin,
              cloudSession.createAuthedFetch(cloudFetch, targetAccountId),
            );
            if (
              previousTarget &&
              previousTarget !== nextRemote &&
              previousTarget !== host?.connection
            ) {
              await previousTarget.close();
            }
            // Changing the visible workspace keeps the local Host, channel gateway
            // (morphlink), local edge relay, and local Runtime running in the
            // background so IM channels remain reachable. Only the Desktop quit
            // barrier closes them.
            await cloudNetworkSession.closeAllConnections?.().catch(() => {});
            await clearWorkspaceOriginCookies(cloudSession.workspaceOrigin);
            cloudSession.setMode(
              "cloud",
              cloudEdgeManager.getEdgeState(),
              targetAccountId,
            );
            activeCloudAccountId = targetAccountId;
            application.replace(nextRemote);
            connection = { mode: "cloud", url: cloudSession.workspaceOrigin };
            if (reload && window && !window.isDestroyed()) {
              await window.loadURL(uiURL + "/");
              window.webContents.navigationHistory.clear();
            }
            void cloudSession
              .refreshAccount(cloudEdgeManager.getEdgeState(), targetAccountId)
              .then((snapshot) => {
                if (
                  connection?.mode === "cloud" &&
                  activeCloudAccountId === targetAccountId &&
                  snapshot.activeAccountId === targetAccountId &&
                  !snapshot.account?.inviteRequired
                ) {
                  return cloudEdgeManager.reconcile();
                }
              })
              .catch(() => {});
          } else {
            await cloudEdgeManager.stopForAccountSwitch();
            const nextHost = await ensureLocalHost({
              waitForRuntime: true,
            });
            if (previousTarget && previousTarget !== nextHost.connection) {
              await previousTarget.close();
            }
            await cloudNetworkSession.closeAllConnections?.().catch(() => {});
            await clearWorkspaceOriginCookies(cloudSession.workspaceOrigin);
            activeCloudAccountId = null;
            application.replace(nextHost.connection);
            host = nextHost;
            connection = { mode: "local", directory: localDirectory };
            await localEdgeRelay?.reconcile().catch(() => {});
            await localMobileBridge?.reconcile().catch(() => {});
            cloudSession.setMode("local", cloudEdgeManager.getEdgeState());
            if (reload && window && !window.isDestroyed()) {
              await window.loadURL(uiURL + "/");
              window.webContents.navigationHistory.clear();
            }
          }
        });

      const switchCloudAgent = async (
        agentId,
        accountId = null,
        { reload = true, enterCloud = false } = {},
      ) => {
        const targetAccountId =
          typeof accountId === "string" && accountId.trim()
            ? accountId.trim()
            : cloudSession.getActiveAccountId();
        cloudSession.setActiveAgentId(
          agentId,
          targetAccountId,
          cloudEdgeManager.getEdgeState(),
        );
        const isViewingTargetCloud =
          connection?.mode === "cloud" &&
          activeCloudAccountId === targetAccountId;
        if (!isViewingTargetCloud && enterCloud) {
          await activateMode("cloud", {
            reload,
            accountId: targetAccountId,
          });
          return cloudSession.getState(cloudEdgeManager.getEdgeState());
        }
        if (isViewingTargetCloud) {
          await runModeSwitch(async () => {
            browser?.close();
            scriptExports?.invalidate();
            messageImages?.invalidate();
            application.invalidate();
            await cloudEdgeManager.stopForAccountSwitch();
            const previousTarget = application.current();
            const nextRemote = await createRemoteConnection(
              cloudSession.workspaceOrigin,
              cloudSession.createAuthedFetch(cloudFetch, targetAccountId),
            );
            if (previousTarget && previousTarget !== nextRemote) {
              await previousTarget.close();
            }
            await cloudNetworkSession.closeAllConnections?.().catch(() => {});
            await clearWorkspaceOriginCookies(cloudSession.workspaceOrigin);
            application.replace(nextRemote);
            if (reload && window && !window.isDestroyed()) {
              await window.loadURL(uiURL + "/");
              window.webContents.navigationHistory.clear();
            }
            if (!cloudSession.getAccount(targetAccountId)?.inviteRequired) {
              void cloudEdgeManager.reconcile().catch(() => {});
            }
          });
        }
        return cloudSession.getState(cloudEdgeManager.getEdgeState());
      };

      cloudSession.onLoginCompleted = async (snapshot, meta = {}) => {
        const loggedInId =
          typeof meta?.accountId === "string" && meta.accountId
            ? meta.accountId
            : snapshot.activeAccountId;
        const inviteRequired =
          typeof meta?.inviteRequired === "boolean"
            ? meta.inviteRequired
            : Boolean(
                snapshot.accounts?.find((item) => item.id === loggedInId)?.account
                  ?.inviteRequired ?? snapshot.account?.inviteRequired,
              );
        const wasWelcomePending =
          typeof cloudSession.isWelcomePending === "function" &&
          cloudSession.isWelcomePending();
        cloudSession.consumeRestoreCloudOnLogin();
        if (!inviteRequired && wasWelcomePending) {
          cloudSession.completeWelcome("cloud", cloudEdgeManager.getEdgeState());
        }
        if (!lockedToRemoteCenter && loggedInId && !inviteRequired) {
          await activateMode("cloud", { reload: true, accountId: loggedInId });
        }
      };

      if (!lockedToRemoteCenter && connection?.mode === "cloud") {
        void cloudSession
          .refreshAccount(cloudEdgeManager.getEdgeState())
          .then((snapshot) => {
            if (!snapshot.account?.inviteRequired && snapshot.hasSession) {
              return cloudEdgeManager.reconcile();
            }
          })
          .catch(() => {});
      } else if (!lockedToRemoteCenter && cloudSession.getToken()) {
        void cloudSession
          .refreshAccount(cloudEdgeManager.getEdgeState())
          .catch(() => {});
      }

      const localHtmlPreview = createLocalHtmlPreviewBroker({
        parentOrigin: "morphz://app",
      });
      appSession.protocol.handle(PREVIEW_SCHEME, async (request) => {
        let activeIdentity = null;
        if (connection?.mode === "local" && host) {
          try {
            const boot = await application.call("platform.bootstrap");
            if (boot?.centerId && boot?.principalId && boot?.csrfToken) {
              activeIdentity = {
                centerId: boot.centerId,
                principalId: boot.principalId,
                identityGeneration: boot.csrfToken,
              };
            }
          } catch {
            activeIdentity = null;
          }
        }
        const resolved = localHtmlPreview.resolveRequest(
          request.url,
          activeIdentity,
        );
        return new Response(resolved.body, {
          status: resolved.status,
          headers: resolved.headers,
        });
      });
      const resources = embeddedResources(
        join(__dirname, "../../dist/web"),
        application,
      );
      appSession.protocol.handle("morphz", (request) => {
        const url = new URL(request.url);
        if (
          url.host === "app" &&
          url.pathname === failurePath &&
          request.method === "GET"
        )
          return failurePage(startupFailure, uiURL + "/");
        return url.host === "app" &&
          url.pathname === restorePath &&
          request.method === "GET"
          ? emptyPage()
          : resources(request);
      });
      if (!hot && connection.mode === "local" && profileWasPresent) {
        try {
          const identity = await application.call("platform.bootstrap");
          preferences = await collectLegacyPreferences(
            BrowserWindow,
            appSession,
            legacyOrigins(process.argv),
            identity,
          );
        } catch (error) {
          if (error?.status !== 401) throw error;
          // A logged-out team center must not restore another identity's storage.
        }
      }
      registerApplicationBridge(
        ipcMain,
        application,
        requireMain,
        () => {
          // A confirmed login/logout changes the owner of persistent guest
          // storage. Disconnecting a stream alone must not discard a form, but
          // an identity transition must never retain another Principal's page.
          browser?.close();
          messageImages?.invalidate();
          localHtmlPreview?.revokeAll();
          host?.localDocumentService?.revokeAllWatchers?.();
          if (connection?.mode === "local") host?.persistAuthentication();
        },
        createSessionFileOpener({
          shell,
          tempDir: tmpdir(),
          localTarget: localFileTarget,
          chooseDestination: (name) =>
            dialog.showSaveDialog(window, {
              title: "保存文件",
              defaultPath: join(app.getPath("downloads"), name),
              properties: ["showOverwriteConfirmation"],
            }),
        }),
        localFileTarget,
      );
      registerComposerFiles(
        ipcMain,
        requireMain,
        application,
        composerSelections,
        (boot) => {
          if (connection.mode === "cloud") {
            return cloudEdgeManager.isConnectedLocal()
              ? cloudEdgeManager.getEdgeState().targetId ?? undefined
              : undefined;
          }
          if (connection.mode !== "local" || !boot.capabilities.runtime)
            return undefined;
          if (!boot.capabilities.browserEdge)
            throw new Error("当前 Runtime 无法使用本地文件，请更新后重试。");
          return host
            ?.localFileExecutionNode({
              principalId: boot.principalId,
              actantId: boot.actantId,
            })
            ?.catch(() => undefined);
        },
      );
      if (connection.mode === "local" || !lockedToRemoteCenter)
        registerWritingBridge(
          ipcMain,
          requireMain,
          () => (connection?.mode === "local" ? host : null),
          () => connection.directory ?? localDirectory,
        );
      const { buildScriptDocx } =
        await import("../../dist/service/packages/core/src/script-studio-docx.js");
      scriptExports = createScriptExportSaver({
        connection: application,
        requireMain,
        getWindow: () => window,
        dialog,
        buildDocx: buildScriptDocx,
      });
      ipcMain.handle("script-exports:save", (event, request) =>
        scriptExports.save(event, request),
      );
      messageImages = createMessageImageOutput({
        connection: application,
        requireMain,
        getWindow: () => window,
        dialog,
        nativeImage,
        clipboard,
        ClipboardItem,
      });
      ipcMain.handle("message-images:copy", (event, request) =>
        messageImages.copy(event, request),
      );
      ipcMain.handle("message-images:save", (event, request) =>
        messageImages.save(event, request),
      );
      if (process.platform === "darwin") {
        app.setActivationPolicy("regular");
        // Use the bundle icon. A runtime NSImage override bypasses the system's
        // app-icon masking/normalization and displays our square avatar raw.
      }
      ipcMain.handle("appearance:mode", (event, mode) => {
        requireMain(event);
        return appearance.setMode(mode);
      });
      ipcMain.handle("capture:select", async (event, options) => {
        requireMain(event);
        if (!window.isFocused()) throw new Error("请先回到 Morphz 窗口。");
        const result = await capture.select(options);
        requireMain(event);
        return result;
      });
      ipcMain.handle("capture:cancel", (event) => {
        requireMain(event);
        capture.cancel();
      });
      ipcMain.handle("voice:microphone", async (event) => {
        requireMain(event);
        if (!window.isFocused()) throw new Error("请先回到 Morphz 窗口。");
        const generation = ++microphoneRequest;
        const allowed =
          process.platform !== "darwin" ||
          (await systemPreferences.askForMediaAccess("microphone"));
        requireMain(event);
        if (generation !== microphoneRequest || !window.isFocused())
          return false;
        if (allowed) microphone.arm();
        return allowed;
      });
      ipcMain.handle("voice:cancel-microphone", (event) => {
        requireMain(event);
        microphoneRequest++;
        microphone.cancel();
      });
      for (const name of [
        // Browser operations stay object-scoped; external links have a separate,
        // scheme-limited handler and never expose an arbitrary shell command.
        "open",
        "navigate",
        "control",
        "visibility",
        "agentAccess",
        "close",
        "state",
        "reveal",
      ]) {
        ipcMain.handle("browser:" + name, (event, ...args) => {
          requireMain(event);
          if (!browser) throw new Error("浏览器尚未准备好。");
          return browser[name](...args);
        });
      }
      ipcMain.handle("browser:tasks", async (event, projectId) => {
        requireMain(event);
        const active = host;
        if (projectId === null)
          return Boolean(active && connection?.mode === "local" && active.browserTasks.current());
        if (!active || connection?.mode !== "local" || !projectId ||
            typeof projectId !== "string" || projectId.length > 100)
          throw new Error("请在本机工作区打开对应项目。");
        const authorize = async () => {
          requireMain(event);
          const boot = await active.connection.call("platform.bootstrap");
          const project = await active.connection.call("projects.get",
            { projectId }, { identityGeneration: boot.csrfToken });
          requireMain(event);
          if (host !== active || project?.id !== projectId || project.deletedAt)
            throw new Error("该项目已不可用。");
          return boot;
        };
        await active.browserTasks.current()?.menu(projectId, authorize, window);
      });
      function localFileTarget() {
        if (connection?.mode === "local" && host)
          return { id: "target-default", root: null };
        if (connection?.mode !== "cloud" || !cloudEdgeManager?.isConnectedLocal())
          return null;
        const edge = cloudEdgeManager.getEdgeState();
        const root = edge.state === "attached_external"
          ? edge.holderWorkspace
          : edge.workspaceDir;
        if (!edge.targetId || typeof root !== "string" || !isAbsolute(root.trim()))
          return null;
        return { id: edge.targetId, root: root.trim() };
      }
      const fileManagerRevealLabel = (isDirectory, locale) => {
        const isEn = typeof locale === "string" && locale.toLowerCase().startsWith("en");
        if (process.platform === "darwin") {
          if (isEn) return isDirectory ? "Open in Finder" : "Reveal in Finder";
          return isDirectory ? "在 Finder 中打开" : "在 Finder 中显示";
        }
        if (process.platform === "win32") {
          if (isEn) {
            return isDirectory
              ? "Open in File Explorer"
              : "Show in File Explorer";
          }
          return isDirectory
            ? "在文件资源管理器中打开"
            : "在文件资源管理器中显示";
        }
        if (isEn) {
          return isDirectory ? "Open in File Manager" : "Show in File Manager";
        }
        return isDirectory ? "在文件管理器中打开" : "在文件管理器中显示";
      };
      ipcMain.handle(
        "file-link-menu",
        createFileLinkMenu({
          requireMain,
          current: application.current,
          localTarget: localFileTarget,
          popup: (original) => new Promise((resolve) => {
            const items = original
              ? [
                  { label: "在 Morphz 中打开", click: () => resolve("open") },
                  {
                    label: fileManagerRevealLabel(false),
                    click: () => resolve("reveal"),
                  },
                ]
              : [{ label: "下载到本机…", click: () => resolve("download") }];
            Menu.buildFromTemplate(items).popup({
              window,
              callback: () => setImmediate(() => resolve(null)),
            });
          }),
        }),
      );
      ipcMain.handle(
        "open-local-file",
        createLocalFileOpener({
          requireMain,
          shell,
          isLocal: () => Boolean(localFileTarget()),
          allowedRoots: () => {
            const target = localFileTarget();
            return !target ? [] : target.root === null ? null : [target.root];
          },
        }),
      );
      ipcMain.handle("cloud:state", (event) => {
        requireMain(event);
        return cloudSession.getState(cloudEdgeManager.getEdgeState());
      });
      ipcMain.handle("cloud:refresh-state", async (event, accountId) => {
        requireMain(event);
        const targetId =
          typeof accountId === "string" && accountId ? accountId : null;
        await cloudSession.refreshAccount(
          targetId ? null : cloudEdgeManager.getEdgeState(),
          targetId,
        );
        if (
          connection?.mode === "cloud" &&
          (!targetId || targetId === activeCloudAccountId)
        ) {
          await cloudEdgeManager.reconcile();
        }
        return cloudSession.getState(cloudEdgeManager.getEdgeState());
      });
      ipcMain.handle("cloud:login-providers", async (event) => {
        requireMain(event);
        return cloudSession.getLoginProviders();
      });
      ipcMain.handle("cloud:start-login", async (event, options) => {
        requireMain(event);
        const prompt =
          options && typeof options === "object" && options.prompt === "select_account"
            ? "select_account"
            : undefined;
        const provider =
          options && typeof options === "object" && typeof options.provider === "string" && options.provider.trim()
            ? options.provider.trim()
            : undefined;
        const nextOpts = {
          ...(prompt ? { prompt } : {}),
          ...(provider ? { provider } : {}),
        };
        return cloudSession.startLogin(Object.keys(nextOpts).length > 0 ? nextOpts : undefined);
      });
      ipcMain.handle("cloud:list-identities", async (event, accountId) => {
        requireMain(event);
        return cloudSession.listIdentities(accountId);
      });
      ipcMain.handle("cloud:start-bind-identity", async (event, provider, accountId) => {
        requireMain(event);
        return cloudSession.startBindIdentity(provider, accountId);
      });
      ipcMain.handle("cloud:send-bind-email-otp", async (event, email, accountId) => {
        requireMain(event);
        return cloudSession.sendBindEmailOtp(email, accountId);
      });
      ipcMain.handle("cloud:verify-bind-email-otp", async (event, email, code, accountId) => {
        requireMain(event);
        return cloudSession.verifyBindEmailOtp(email, code, accountId);
      });
      ipcMain.handle("cloud:unlink-identity", async (event, provider, subject, accountId) => {
        requireMain(event);
        return cloudSession.unlinkIdentity(provider, subject, accountId);
      });
      ipcMain.handle("cloud:cancel-login", (event) => {
        requireMain(event);
        return cloudSession.cancelLogin();
      });
      ipcMain.handle("cloud:redeem-invite", async (event, code, accountId) => {
        requireMain(event);
        const wasWelcomePending =
          typeof cloudSession.isWelcomePending === "function" &&
          cloudSession.isWelcomePending();
        const targetId =
          typeof accountId === "string" && accountId ? accountId : null;
        const next = await cloudSession.redeemInvite(code, targetId);
        const resolvedId = targetId ?? next.activeAccountId;
        const resolvedEntry = next.accounts?.find(
          (item) => item.id === resolvedId,
        );
        if (
          !lockedToRemoteCenter &&
          resolvedId &&
          !resolvedEntry?.account?.inviteRequired
        ) {
          if (wasWelcomePending) {
            cloudSession.completeWelcome("cloud", cloudEdgeManager.getEdgeState());
          }
          await activateMode("cloud", { reload: true, accountId: resolvedId });
        }
        return cloudSession.getState(cloudEdgeManager.getEdgeState());
      });
      ipcMain.handle("cloud:complete-welcome", async (event, choice) => {
        requireMain(event);
        const modeChoice = choice === "cloud" ? "cloud" : "local";
        if (modeChoice === "local" && !lockedToRemoteCenter) {
          const ready = await managedRuntime?.whenReady({ timeoutMs: 5000 });
          if (ready && application) {
            try {
              const boot = await application.call("platform.bootstrap");
              await application.call("connection.check", undefined, {
                identityGeneration: boot.csrfToken,
              });
            } catch {}
          }
        }
        return cloudSession.completeWelcome(
          modeChoice,
          cloudEdgeManager.getEdgeState(),
        );
      });
      ipcMain.handle("cloud:set-tour-completed", (event, completed) => {
        requireMain(event);
        return cloudSession.setTourCompleted(
          Boolean(completed),
          cloudEdgeManager.getEdgeState(),
        );
      });
      ipcMain.handle("cloud:logout", async (event, accountId) => {
        requireMain(event);
        const explicitId =
          typeof accountId === "string" && accountId ? accountId : null;
        const isActiveTarget =
          !explicitId ||
          explicitId === activeCloudAccountId ||
          explicitId === cloudSession.getActiveAccountId();
        const wasCloud = connection?.mode === "cloud";
        if (isActiveTarget) {
          await cloudEdgeManager.stopForAccountSwitch();
          await clearWorkspaceOriginCookies(cloudSession.workspaceOrigin);
        }
        await cloudSession.logout(explicitId);
        if (isActiveTarget && wasCloud && !lockedToRemoteCenter) {
          await activateMode("local", { reload: true });
        }
        return cloudSession.getState(cloudEdgeManager.getEdgeState());
      });
      ipcMain.handle("cloud:switch-mode", async (event, mode, accountId) => {
        requireMain(event);
        await activateMode(mode, { reload: true, accountId });
        return cloudSession.getState(cloudEdgeManager.getEdgeState());
      });
      ipcMain.handle("cloud:switch-account", async (event, accountId) => {
        requireMain(event);
        if (typeof accountId !== "string" || !accountId.trim()) {
          throw new Error("未指定要切换的云端账号。");
        }
        await activateMode("cloud", {
          reload: true,
          accountId: accountId.trim(),
        });
        return cloudSession.getState(cloudEdgeManager.getEdgeState());
      });
      ipcMain.handle("cloud:list-agents", async (event, options, accountId) => {
        requireMain(event);
        return cloudSession.listAgents(options, accountId);
      });
      ipcMain.handle("cloud:create-agent", async (event, input, accountId) => {
        requireMain(event);
        return cloudSession.createAgent(input, accountId);
      });
      ipcMain.handle("cloud:update-agent", async (event, agentId, patch, accountId) => {
        requireMain(event);
        return cloudSession.updateAgent(agentId, patch, accountId);
      });
      ipcMain.handle("cloud:delete-agent", async (event, agentId, accountId) => {
        requireMain(event);
        const resolvedAccountId =
          typeof accountId === "string" && accountId.trim()
            ? accountId.trim()
            : cloudSession.getActiveAccountId();
        const prevActiveAgentId = cloudSession.getActiveAgentId(resolvedAccountId);
        const result = await cloudSession.deleteAgent(agentId, resolvedAccountId);
        const nextActiveAgentId = cloudSession.getActiveAgentId(resolvedAccountId);
        if (
          prevActiveAgentId === agentId &&
          nextActiveAgentId &&
          connection?.mode === "cloud" &&
          activeCloudAccountId === resolvedAccountId
        ) {
          await switchCloudAgent(nextActiveAgentId, resolvedAccountId, { reload: true });
        }
        return result;
      });
      ipcMain.handle("cloud:switch-agent", async (event, agentId, accountId, options) => {
        requireMain(event);
        return switchCloudAgent(agentId, accountId, options);
      });
      ipcMain.handle("cloud:upload-preflight", async (event) => {
        requireMain(event);
        return localAgentUploader.preflight();
      });
      ipcMain.handle("cloud:upload-state", async (event) => {
        requireMain(event);
        return localAgentUploader.getState();
      });
      ipcMain.handle("cloud:upload-start", async (event, options) => {
        requireMain(event);
        return localAgentUploader.startUpload(options);
      });
      ipcMain.handle("cloud:upload-cancel", async (event) => {
        requireMain(event);
        return localAgentUploader.cancelUpload();
      });
      ipcMain.handle(
        "cloud:set-edge-enabled",
        async (event, enabled, accountId) => {
          requireMain(event);
          const edge = await cloudEdgeManager.setEnabled(enabled, accountId);
          return cloudSession.getState(edge);
        },
      );
      ipcMain.handle("cloud:choose-edge-workspace", async (event, accountId) => {
        requireMain(event);
        const edge = await cloudEdgeManager.chooseWorkspace(window, accountId);
        return cloudSession.getState(edge);
      });
      ipcMain.handle(
        "cloud:set-edge-lock-workspace",
        async (event, locked, accountId) => {
          requireMain(event);
          const edge = await cloudEdgeManager.setLockWorkspace(
            locked,
            accountId,
          );
          return cloudSession.getState(edge);
        },
      );
      ipcMain.handle("cloud:take-over-edge", async (event) => {
        requireMain(event);
        const edge = await cloudEdgeManager.takeOverFromExternal();
        return cloudSession.getState(edge);
      });
      ipcMain.handle("cloud:list-edge-nodes", async (event, cursor, accountId) => {
        requireMain(event);
        return cloudEdgeManager.listCloudEdgeNodes({ cursor, accountId });
      });
      ipcMain.handle("cloud:sandbox-status", async (event) => {
        requireMain(event);
        return cloudEdgeManager.getCloudSandboxStatus();
      });
      ipcMain.handle("cloud:sandbox-action", async (event, action, body) => {
        requireMain(event);
        return cloudEdgeManager.runCloudSandboxAction(action, body);
      });
      ipcMain.handle("cloud:create-edge-pairing", async (event, options) => {
        requireMain(event);
        return cloudEdgeManager.createCloudEdgePairing(options);
      });
      ipcMain.handle(
        "cloud:rename-edge-node",
        async (event, nodeId, name, accountId) => {
          requireMain(event);
          return cloudEdgeManager.renameCloudEdgeNode(nodeId, name, accountId);
        },
      );
      ipcMain.handle(
        "cloud:revoke-edge-node",
        async (event, nodeId, expectedRevision, accountId) => {
          requireMain(event);
          const edge = await cloudEdgeManager.revokeEdgeNode(
            nodeId,
            expectedRevision,
            accountId,
          );
          return cloudSession.getState(edge);
        },
      );
      ipcMain.handle("cloud:list-edge-local-leases", async (event) => {
        requireMain(event);
        return cloudEdgeManager.listLocalLeases();
      });
      ipcMain.handle("cloud:revoke-edge-local-lease", async (event, leaseId) => {
        requireMain(event);
        return cloudEdgeManager.revokeLocalLease(leaseId);
      });
      const unavailableLocalEdgeState = () => ({
        available: false,
        enabled: false,
        running: false,
        port: null,
        listeningPort: null,
        preferredHost: null,
        selectedHost: null,
        serverUrl: null,
        hosts: [],
        error: null,
      });
      const requireLocalEdgeHost = () => {
        if (!localEdgeRelay || connection?.mode !== "local" || !host) {
          throw new Error("当前未运行本机智能体工作区。");
        }
        return { relay: localEdgeRelay, localHost: host };
      };
      ipcMain.handle("local-edge:state", (event) => {
        requireMain(event);
        if (!localEdgeRelay || connection?.mode !== "local") {
          return unavailableLocalEdgeState();
        }
        return localEdgeRelay.getState();
      });
      ipcMain.handle("local-edge:set-enabled", async (event, enabled) => {
        requireMain(event);
        const { relay } = requireLocalEdgeHost();
        return relay.setEnabled(Boolean(enabled));
      });
      ipcMain.handle("local-edge:set-preferred-host", async (event, hostValue) => {
        requireMain(event);
        const { relay } = requireLocalEdgeHost();
        return relay.setPreferredHost(hostValue);
      });
      ipcMain.handle("local-edge:refresh-hosts", async (event) => {
        requireMain(event);
        const { relay } = requireLocalEdgeHost();
        return relay.refreshHosts();
      });
      ipcMain.handle("local-edge:create-pairing", async (event, options) => {
        requireMain(event);
        const { relay, localHost } = requireLocalEdgeHost();
        const relayState = await relay.ensureRunning();
        const explicitUrl =
          typeof options?.serverUrl === "string" && options.serverUrl.trim()
            ? buildLocalEdgeServerUrl(options.serverUrl, relayState.port)
            : "";
        const serverUrl = explicitUrl || relayState.serverUrl || "";
        if (!serverUrl) {
          throw new Error(
            "未检测到可用局域网地址，请手动填写本机 IP 或可达地址。",
          );
        }
        const expiresInSeconds =
          typeof options?.expires_in_seconds === "number" &&
          Number.isInteger(options.expires_in_seconds)
            ? options.expires_in_seconds
            : 600;
        const boot = await application.call("platform.bootstrap");
        if (typeof localHost.createLocalEdgePairingCode !== "function") {
          throw new Error("当前桌面版本暂不支持本机节点配对，请重新启动应用。");
        }
        const pairing = await localHost.createLocalEdgePairingCode(
          { principalId: boot.principalId, actantId: boot.actantId },
          expiresInSeconds,
        );
        if (!pairing) {
          throw new Error("内置本地智能体尚未就绪，请稍后重试。");
        }
        return {
          code: pairing.code,
          expiresAt: pairing.expiresAt,
          serverUrl,
          agentId: "local",
          installScriptUrl: "https://morphz.cloud/edge/install",
        };
      });
      ipcMain.handle("local-edge:list-nodes", async (event, cursor) => {
        requireMain(event);
        const { localHost } = requireLocalEdgeHost();
        const boot = await application.call("platform.bootstrap");
        if (typeof localHost.listLocalEdgeNodes !== "function") {
          return { nextCursor: null, nodes: [] };
        }
        const page = await localHost.listLocalEdgeNodes(
          { principalId: boot.principalId, actantId: boot.actantId },
          typeof cursor === "string" ? cursor : undefined,
        );
        return page ?? { nextCursor: null, nodes: [] };
      });
      ipcMain.handle(
        "local-edge:revoke-node",
        async (event, nodeId, expectedRevision) => {
          requireMain(event);
          const { localHost } = requireLocalEdgeHost();
          const boot = await application.call("platform.bootstrap");
          if (typeof localHost.revokeLocalEdgeNode !== "function") {
            throw new Error("当前桌面版本暂不支持移除执行节点。");
          }
          const result = await localHost.revokeLocalEdgeNode(
            { principalId: boot.principalId, actantId: boot.actantId },
            nodeId,
            expectedRevision,
          );
          return result ?? { removed: false, nodeId };
        },
      );
      const unavailableLocalMobileState = () => ({
        available: false,
        enabled: false,
        running: false,
        listeningPort: null,
        preferredHost: null,
        selectedHost: null,
        serverUrl: null,
        webAvailable: false,
        webEnabled: false,
        webRunning: false,
        webListeningPort: null,
        webUrl: null,
        serverName: "",
        certFingerprint: null,
        certNotAfter: null,
        hosts: [],
        error: null,
      });
      const requireLocalMobileHost = () => {
        if (!localMobileBridge || connection?.mode !== "local" || !host) {
          throw new Error("当前未运行本机智能体工作区。");
        }
        return { bridge: localMobileBridge, localHost: host };
      };
      ipcMain.handle("local-mobile:state", (event) => {
        requireMain(event);
        if (!localMobileBridge || connection?.mode !== "local") {
          return unavailableLocalMobileState();
        }
        return localMobileBridge.getState();
      });
      ipcMain.handle("local-mobile:set-enabled", async (event, enabled) => {
        requireMain(event);
        const { bridge } = requireLocalMobileHost();
        return bridge.setEnabled(Boolean(enabled));
      });
      ipcMain.handle("local-mobile:set-web-enabled", async (event, enabled) => {
        requireMain(event);
        const { bridge } = requireLocalMobileHost();
        return bridge.setWebEnabled(Boolean(enabled));
      });
      ipcMain.handle("local-mobile:set-preferred-host", async (event, hostValue) => {
        requireMain(event);
        const { bridge } = requireLocalMobileHost();
        return bridge.setPreferredHost(hostValue);
      });
      ipcMain.handle("local-mobile:refresh-hosts", async (event) => {
        requireMain(event);
        const { bridge } = requireLocalMobileHost();
        return bridge.refreshHosts();
      });
      ipcMain.handle("local-mobile:create-pairing", async (event, options) => {
        requireMain(event);
        const { bridge } = requireLocalMobileHost();
        const boot = await application.call("platform.bootstrap");
        const collaboratorId =
          typeof options?.collaboratorId === "string" && options.collaboratorId.trim()
            ? options.collaboratorId.trim()
            : null;
        const collaboratorName =
          typeof options?.collaboratorName === "string" && options.collaboratorName.trim()
            ? options.collaboratorName.trim()
            : null;
        return bridge.createPairing({
          access: { principalId: boot.principalId, actantId: boot.actantId },
          displayName: boot.displayName || "我",
          collaboratorId,
          collaboratorName,
          serverUrlOverride:
            typeof options?.serverUrl === "string" ? options.serverUrl : null,
        });
      });
      ipcMain.handle("local-mobile:create-web-pairing", async (event, options) => {
        requireMain(event);
        const { bridge } = requireLocalMobileHost();
        const boot = await application.call("platform.bootstrap");
        const collaboratorId =
          typeof options?.collaboratorId === "string" && options.collaboratorId.trim()
            ? options.collaboratorId.trim()
            : null;
        const collaboratorName =
          typeof options?.collaboratorName === "string" && options.collaboratorName.trim()
            ? options.collaboratorName.trim()
            : null;
        return bridge.createWebPairing({
          access: { principalId: boot.principalId, actantId: boot.actantId },
          displayName: boot.displayName || "我",
          collaboratorId,
          collaboratorName,
          serverUrlOverride:
            typeof options?.serverUrl === "string" ? options.serverUrl : null,
        });
      });
      ipcMain.handle("local-mobile:list-devices", async (event) => {
        requireMain(event);
        const { localHost } = requireLocalMobileHost();
        const boot = await application.call("platform.bootstrap");
        const access = { principalId: boot.principalId, actantId: boot.actantId };
        const page = await localHost.listApiTokensForAccess(access, { limit: 100 });
        const items = Array.isArray(page?.items) ? page.items : Array.isArray(page) ? page : [];
        let collaborators = [];
        if (typeof localHost.listCollaboratorsForAccess === "function") {
          try {
            const cPage = await localHost.listCollaboratorsForAccess(access, { limit: 100 });
            const cItems = Array.isArray(cPage?.items) ? cPage.items : [];
            collaborators = cItems
              .filter((c) => c.status === "active" && !(c.revokedAt ?? c.revoked_at))
              .map((c) => ({
                id: c.id ?? c.collaborator_id,
                name: c.name,
                kind: c.kind,
              }));
          } catch {}
        }
        return {
          devices: items
            .filter(
              (t) =>
                typeof t?.name === "string" &&
                (t.name.startsWith("手机 · ") || t.name.startsWith("手机网页 · ")),
            )
            .map((t) => ({
              tokenId: t.id ?? t.token_id,
              kind: t.name.startsWith("手机网页 · ") ? "web" : "native",
              name: t.name,
              tokenPrefix: t.tokenPrefix ?? t.token_prefix,
              collaboratorId: t.collaboratorId ?? t.collaborator_id ?? null,
              collaboratorName: t.collaboratorName ?? t.collaborator_name ?? null,
              status: t.status,
              lastUsedAt: t.lastUsedAt ?? t.last_used_at ?? null,
              createdAt: t.createdAt ?? t.created_at,
              revokedAt: t.revokedAt ?? t.revoked_at ?? null,
            })),
          collaborators,
          currentPrincipalId: boot.principalId,
          currentDisplayName: boot.displayName || "我",
        };
      });
      ipcMain.handle("local-mobile:revoke-device", async (event, tokenId) => {
        requireMain(event);
        const { localHost } = requireLocalMobileHost();
        if (typeof tokenId !== "string" || !tokenId.trim()) {
          throw new Error("设备令牌标识无效。");
        }
        const boot = await application.call("platform.bootstrap");
        return localHost.revokeApiTokenForAccess(
          { principalId: boot.principalId, actantId: boot.actantId },
          tokenId.trim(),
        );
      });
      ipcMain.handle("open-external", async (event, value) => {
        requireMain(event);
        if (typeof value !== "string" || value.length > 8192)
          throw new Error("链接地址无效。");
        const parsed = new URL(value);
        if (
          !["https:", "http:"].includes(parsed.protocol) ||
          parsed.username ||
          parsed.password
        )
          throw new Error("只能打开不含登录凭据的 HTTP 或 HTTPS 链接。");
        await shell.openExternal(parsed.href);
      });
      ipcMain.handle("open-runtime-dashboard", async (event) => {
        requireMain(event);
        const href =
          (await host?.ensureRuntimeDashboardUrl?.()) ??
          host?.localRuntimeUrl?.() ??
          null;
        if (!href || typeof href !== "string") {
          throw new Error("本地智能体尚未就绪，暂时无法打开 Dashboard。");
        }
        const parsed = new URL(href);
        if (
          !["https:", "http:"].includes(parsed.protocol) ||
          parsed.username ||
          parsed.password
        ) {
          throw new Error("Dashboard 地址无效。");
        }
        await shell.openExternal(parsed.href);
      });
      const pendingDirectorySelections = new Map();
      const SELECTION_TTL_MS = 10 * 60 * 1000;
      const prunePendingSelections = () => {
        const now = Date.now();
        for (const [key, entry] of pendingDirectorySelections) {
          if (entry.expiresAt <= now) {
            pendingDirectorySelections.delete(key);
          }
        }
        while (pendingDirectorySelections.size >= 32) {
          const oldest = pendingDirectorySelections.keys().next().value;
          if (!oldest) break;
          pendingDirectorySelections.delete(oldest);
        }
      };

      ipcMain.handle("directories:pick", async (event) => {
        requireMain(event);
        if (connection?.mode !== "local" || !host) {
          throw new Error("仅本机桌面端支持选择目录。");
        }
        const before = await application.call("platform.bootstrap");
        const result = await dialog.showOpenDialog(window, {
          title: "选择代码目录",
          buttonLabel: "选择目录",
          message: "选择一个或多个本机目录加入项目工作区。",
          properties: ["openDirectory", "multiSelections"],
        });
        requireMain(event);
        if (result.canceled || !result.filePaths[0]) return null;
        const current = await application.call("platform.bootstrap");
        if (
          current.csrfToken !== before.csrfToken ||
          current.principalId !== before.principalId
        ) {
          throw new Error("身份已切换，请重新选择目录。");
        }
        prunePendingSelections();
        const itemMap = new Map();
        const items = [];
        const seen = new Set();
        for (const rawPath of result.filePaths.slice(0, 32)) {
          if (typeof rawPath !== "string" || !isAbsolute(rawPath)) continue;
          try {
            const rawStat = lstatSync(rawPath);
            if (rawStat.isSymbolicLink() || !rawStat.isDirectory()) continue;
            const realPath = realpathSync(rawPath);
            if (seen.has(realPath)) continue;
            seen.add(realPath);
            const itemId = randomUUID();
            itemMap.set(itemId, realPath);
            items.push({
              id: itemId,
              name: basename(realPath) || realPath,
              path: realPath,
            });
          } catch {
            // Skip unreadable directory entries
          }
        }
        if (items.length === 0) return null;
        const selectionId = randomUUID();
        pendingDirectorySelections.set(selectionId, {
          principalId: current.principalId,
          items: itemMap,
          expiresAt: Date.now() + SELECTION_TTL_MS,
        });
        return { selectionId, items };
      });

      ipcMain.handle(
        "directories:commitSelection",
        async (event, selections, projectId, conversationId) => {
          requireMain(event);
          if (
            connection?.mode !== "local" ||
            !host ||
            typeof projectId !== "string" ||
            !/^[a-zA-Z0-9_-]{1,100}$/.test(projectId) ||
            (conversationId !== null &&
              conversationId !== undefined &&
              (typeof conversationId !== "string" ||
                !/^[a-zA-Z0-9_-]{1,100}$/.test(conversationId)))
          ) {
            throw new Error("目录授权范围无效。");
          }
          if (!Array.isArray(selections)) {
            throw new Error("目录选择参数无效。");
          }
          const current = await application.call("platform.bootstrap");
          const now = Date.now();
          const resolvedPaths = [];
          const seen = new Set();
          const consumedIds = [];
          for (const batch of selections.slice(0, 16)) {
            if (!batch || typeof batch.selectionId !== "string") continue;
            const entry = pendingDirectorySelections.get(batch.selectionId);
            if (!entry || entry.expiresAt <= now) {
              pendingDirectorySelections.delete(batch.selectionId);
              throw new Error("目录选择已过期，请重新选择目录。");
            }
            if (entry.principalId !== current.principalId) {
              throw new Error("身份已切换，请重新选择目录。");
            }
            consumedIds.push(batch.selectionId);
            const ids = Array.isArray(batch.itemIds) ? batch.itemIds.slice(0, 32) : [];
            for (const itemId of ids) {
              if (typeof itemId !== "string") continue;
              const targetPath = entry.items.get(itemId);
              if (!targetPath || seen.has(targetPath)) continue;
              seen.add(targetPath);
              resolvedPaths.push(targetPath);
              if (resolvedPaths.length >= 32) break;
            }
            if (resolvedPaths.length >= 32) break;
          }
          if (resolvedPaths.length === 0) {
            for (const id of consumedIds) pendingDirectorySelections.delete(id);
            return [];
          }
          const scopeParams = conversationId
            ? { projectId, conversationId }
            : { projectId };
          await application.call("directories.scope", scopeParams, {
            identityGeneration: current.csrfToken,
          });
          const granted = host.localFiles.selectDirectories(
            resolvedPaths,
            projectId,
            conversationId ?? undefined,
            {
              principalId: current.principalId,
              actantId: current.actantId,
            },
          );
          for (const id of consumedIds) pendingDirectorySelections.delete(id);
          return granted;
        },
      );

      ipcMain.handle("directories:discardSelection", (event, selectionIds) => {
        requireMain(event);
        if (!Array.isArray(selectionIds)) return;
        for (const id of selectionIds.slice(0, 32)) {
          if (typeof id === "string") pendingDirectorySelections.delete(id);
        }
      });

      ipcMain.handle(
        "directories:choose",
        async (event, projectId, conversationId) => {
          requireMain(event);
          if (
            connection?.mode !== "local" ||
            !host ||
            typeof projectId !== "string" ||
            !/^[a-zA-Z0-9_-]{1,100}$/.test(projectId) ||
            (conversationId !== null &&
              conversationId !== undefined &&
              (typeof conversationId !== "string" ||
                !/^[a-zA-Z0-9_-]{1,100}$/.test(conversationId)))
          )
            throw new Error("目录授权范围无效。");
          const scopeParams = conversationId
            ? { projectId, conversationId }
            : { projectId };
          const before = await application.call("platform.bootstrap");
          await application.call("directories.scope", scopeParams, {
            identityGeneration: before.csrfToken,
          });
          const result = await dialog.showOpenDialog(window, {
            title: conversationId ? "授权 Agent 读写目录" : "添加项目默认读写目录",
            buttonLabel: "允许读写",
            message: conversationId
              ? "此对话在本机执行时，Agent 可在所选目录读写文件和运行命令。可随时撤销。"
              : "项目内的对话在本机执行时，Agent 可在所选目录读写文件和运行命令。可从项目概览移除。",
            properties: ["openDirectory", "multiSelections"],
          });
          requireMain(event);
          if (result.canceled || !result.filePaths[0]) return null;
          const current = await application.call("platform.bootstrap");
          if (
            current.csrfToken !== before.csrfToken ||
            current.principalId !== before.principalId
          )
            throw new Error("身份已切换，请重新授权目录。");
          await application.call("directories.scope", scopeParams, {
            identityGeneration: current.csrfToken,
          });
          const access = {
            principalId: current.principalId,
            actantId: current.actantId,
          };
          return host.localFiles.selectDirectories(
            result.filePaths,
            projectId,
            conversationId ?? undefined,
            access,
          );
        },
      );
      ipcMain.handle("directories:choosePrincipal", async (event) => {
        requireMain(event);
        if (connection?.mode !== "local" || !host)
          throw new Error("全局读写目录仅在本机桌面应用可用。");
        const before = await application.call("platform.bootstrap");
        const result = await dialog.showOpenDialog(window, {
          title: "添加全局读写目录",
          buttonLabel: "允许读写",
          message:
            "授权后，你在桌面端或微信本人私聊发起的本机对话都可直接读写所选目录。可随时在「设置 → 权限」撤销。",
          properties: ["openDirectory", "multiSelections"],
        });
        requireMain(event);
        if (result.canceled || !result.filePaths[0]) return null;
        const current = await application.call("platform.bootstrap");
        if (
          current.csrfToken !== before.csrfToken ||
          current.principalId !== before.principalId
        )
          throw new Error("身份已切换，请重新授权目录。");
        const access = {
          principalId: current.principalId,
          actantId: current.actantId,
        };
        return host.localFiles.selectPrincipalDirectories(
          result.filePaths,
          access,
        );
      });
      ipcMain.handle("files:choose", async (event, projectId, kind) => {
        requireMain(event);
        if (
          connection?.mode !== "local" ||
          !host ||
          typeof projectId !== "string" ||
          !/^[a-zA-Z0-9_-]{1,100}$/.test(projectId) ||
          !["file", "directory"].includes(kind)
        )
          throw new Error("本机文件打开参数无效。");
        const before = await application.call("platform.bootstrap");
        const project = await application.call(
          "projects.get",
          { projectId },
          { identityGeneration: before.csrfToken },
        );
        if (project.deletedAt)
          throw new Error("项目已删除，不能打开本机文件。");
        const result = await dialog.showOpenDialog(window, {
          title:
            kind === "directory"
              ? "打开工作目录（原位读取）"
              : "打开文件（原位读取）",
          properties: [kind === "directory" ? "openDirectory" : "openFile"],
        });
        requireMain(event);
        if (result.canceled || !result.filePaths[0]) return null;
        const current = await application.call("platform.bootstrap");
        if (
          current.csrfToken !== before.csrfToken ||
          current.principalId !== before.principalId
        )
          throw new Error("身份已切换，请重新打开文件。");
        const currentProject = await application.call(
          "projects.get",
          { projectId },
          { identityGeneration: current.csrfToken },
        );
        if (currentProject.deletedAt)
          throw new Error("项目已删除，不能打开本机文件。");
        return host.localFiles.select(result.filePaths[0], projectId, {
          principalId: current.principalId,
          actantId: current.actantId,
        });
      });
      for (const action of ["read", "revoke"])
        ipcMain.handle("files:" + action, async (event, request) => {
          requireMain(event);
          if (connection?.mode !== "local" || !host)
            throw new Error("本机文件访问仅在本机桌面应用可用。");
          const boot = await application.call("platform.bootstrap");
          return application.call("local-files." + action, request, {
            identityGeneration: boot.csrfToken,
          });
        });
      const assertLocalDocumentPrincipal = async () => {
        if (connection?.mode !== "local" || !host?.localDocumentService) {
          throw new Error("本机文件阅读仅在本机桌面应用可用。");
        }
        const boot = await application.call("platform.bootstrap");
        if (
          !boot?.centerId ||
          !boot?.principalId ||
          boot.principalId.startsWith("collab_") ||
          boot.principalId.startsWith("shmem_")
        ) {
          throw new Error("当前身份无权访问本机文件。");
        }
        return boot;
      };
      const localDocumentOpener = createLocalFileOpener({
        requireMain,
        shell,
        isLocal: () => connection?.mode === "local" && Boolean(host),
        allowedRoots: () => null,
      });
      ipcMain.handle(
        "local-documents:choose",
        async (event, projectId, kind) => {
          requireMain(event);
          if (
            typeof projectId !== "string" ||
            !/^[a-zA-Z0-9_-]{1,100}$/.test(projectId) ||
            !["file", "directory"].includes(kind)
          ) {
            throw new Error("本机文件打开参数无效。");
          }
          const before = await assertLocalDocumentPrincipal();
          await application.call(
            "projects.get",
            { projectId },
            { identityGeneration: before.csrfToken },
          );
          const result = await dialog.showOpenDialog(window, {
            title:
              kind === "directory"
                ? "打开本机目录（不上传）"
                : "打开本机文件（不上传）",
            properties: [kind === "directory" ? "openDirectory" : "openFile"],
          });
          requireMain(event);
          if (result.canceled || !result.filePaths[0]) return null;
          const current = await assertLocalDocumentPrincipal();
          if (
            current.csrfToken !== before.csrfToken ||
            current.principalId !== before.principalId ||
            current.centerId !== before.centerId
          ) {
            throw new Error("身份已切换，请重新打开文件。");
          }
          return host.localDocumentService.openPath(
            { centerId: current.centerId, principalId: current.principalId },
            { path: result.filePaths[0], projectId },
          );
        },
      );
      ipcMain.handle("local-documents:open-link", async (event, request) => {
        requireMain(event);
        if (
          !request ||
          typeof request !== "object" ||
          typeof request.projectId !== "string" ||
          !/^[a-zA-Z0-9_-]{1,100}$/.test(request.projectId) ||
          typeof request.path !== "string" ||
          !request.path.trim()
        ) {
          throw new Error("本机文件链接参数无效。");
        }
        const before = await assertLocalDocumentPrincipal();
        const project = await application.call(
          "projects.get",
          { projectId: request.projectId },
          { identityGeneration: before.csrfToken },
        );
        if (project.deletedAt) {
          throw new Error("项目已删除，不能打开本机文件。");
        }
        const current = await assertLocalDocumentPrincipal();
        if (
          current.csrfToken !== before.csrfToken ||
          current.principalId !== before.principalId ||
          current.centerId !== before.centerId
        ) {
          throw new Error("身份已切换，请重新打开文件。");
        }
        const expanded = expandHomePath(request.path.trim());
        if (!expanded) {
          throw new Error("本地文件地址无效，请使用本机绝对路径。");
        }
        return host.localDocumentService.openPath(
          { centerId: current.centerId, principalId: current.principalId },
          { path: expanded, projectId: request.projectId },
        );
      });
      ipcMain.handle(
        "local-documents:open-drop",
        async (event, projectId, filePath) => {
          requireMain(event);
          if (
            typeof projectId !== "string" ||
            !/^[a-zA-Z0-9_-]{1,100}$/.test(projectId) ||
            typeof filePath !== "string" ||
            !filePath.trim()
          ) {
            return null;
          }
          const before = await assertLocalDocumentPrincipal();
          const project = await application.call(
            "projects.get",
            { projectId },
            { identityGeneration: before.csrfToken },
          );
          if (project.deletedAt) {
            throw new Error("项目已删除，不能打开本机文件。");
          }
          const current = await assertLocalDocumentPrincipal();
          if (
            current.csrfToken !== before.csrfToken ||
            current.principalId !== before.principalId ||
            current.centerId !== before.centerId
          ) {
            throw new Error("身份已切换，请重新打开文件。");
          }
          return host.localDocumentService.openPath(
            { centerId: current.centerId, principalId: current.principalId },
            { path: filePath, projectId },
          );
        },
      );
      ipcMain.handle(
        "local-documents:rebind-choose",
        async (event, localDocId) => {
          requireMain(event);
          if (typeof localDocId !== "string" || !localDocId) {
            throw new Error("文档标识无效。");
          }
          const before = await assertLocalDocumentPrincipal();
          const scope = {
            centerId: before.centerId,
            principalId: before.principalId,
          };
          const existing = host.localDocuments.findById(scope, localDocId);
          if (!existing) {
            throw new Error("未找到要重新定位的本机文档记录。");
          }
          const project = await application.call(
            "projects.get",
            { projectId: existing.projectId },
            { identityGeneration: before.csrfToken },
          );
          if (project.deletedAt) {
            throw new Error("项目已删除，不能重新定位本机文件。");
          }
          const result = await dialog.showOpenDialog(window, {
            title:
              existing.entryKind === "directory"
                ? "重新定位本机目录"
                : "重新定位本机文件",
            properties: [
              existing.entryKind === "directory" ? "openDirectory" : "openFile",
            ],
          });
          requireMain(event);
          if (result.canceled || !result.filePaths[0]) return null;
          const current = await assertLocalDocumentPrincipal();
          if (
            current.csrfToken !== before.csrfToken ||
            current.principalId !== before.principalId ||
            current.centerId !== before.centerId
          ) {
            throw new Error("身份已切换，请重新定位文件。");
          }
          return host.localDocumentService.rebindDocument(
            { centerId: current.centerId, principalId: current.principalId },
            { targetLocalDocId: localDocId, newPath: result.filePaths[0] },
          );
        },
      );
      ipcMain.handle(
        "local-documents:reveal",
        async (event, targetPath, isDirectory) => {
          requireMain(event);
          await assertLocalDocumentPrincipal();
          // Always route directories through localDocumentOpener so .app bundles
          // and symlinks are revealed rather than executed by shell.openPath.
          return localDocumentOpener(event, targetPath, isDirectory !== true);
        },
      );
      ipcMain.handle("local-documents:open-default", async (event, targetPath) => {
        requireMain(event);
        await assertLocalDocumentPrincipal();
        return localDocumentOpener(event, targetPath, false);
      });
      ipcMain.handle("local-documents:context-menu", async (event, options) => {
        requireMain(event);
        await assertLocalDocumentPrincipal();
        const opts = options && typeof options === "object" ? options : {};
        const isDirectory = opts.isDirectory === true;
        const isEn = typeof opts.locale === "string" && opts.locale.toLowerCase().startsWith("en");
        const items = [];
        if (opts.canOpenInMorphz !== false && !opts.isDetached) {
          items.push({
            label: isEn ? "Open in Morphz" : "在 Morphz 中打开",
            action: "open",
          });
        }
        if (opts.isDetached) {
          items.push({
            label: isEn
              ? (isDirectory ? "Locate original folder…" : "Locate original file…")
              : (isDirectory ? "重新定位本机目录…" : "重新定位本机文件…"),
            action: "rebind",
          });
        }
        if (opts.path && !opts.isDetached) {
          items.push({
            label: fileManagerRevealLabel(isDirectory, opts.locale),
            action: "reveal",
          });
          if (opts.canOpenDefault !== false && !isDirectory) {
            items.push({
              label: isEn ? "Open with default app" : "使用默认应用打开",
              action: "open-default",
            });
          }
          items.push({ type: "separator" });
          items.push({
            label: isEn ? "Copy path" : "复制路径",
            action: "copy-path",
          });
        }
        if (opts.canPromote && !isDirectory && !opts.isDetached) {
          items.push({ type: "separator" });
          items.push({
            label: isEn
              ? "Save copy to Library"
              : "收入资料库（创建副本）",
            action: "promote",
          });
        }
        if (opts.inLibrary) {
          items.push({
            label: isEn
              ? "Remove from Library (keep original)"
              : "从资料库移除（不删原文件）",
            action: "remove-from-library",
          });
        }
        if (!items.length) return null;
        return new Promise((resolve) => {
          const template = items.map((item) =>
            item.type === "separator"
              ? { type: "separator" }
              : {
                  label: item.label,
                  click: () => resolve(item.action),
                },
          );
          Menu.buildFromTemplate(template).popup({
            window,
            callback: () => setImmediate(() => resolve(null)),
          });
        });
      });
      ipcMain.handle(
        "local-documents:html-preview-open",
        async (event, localDocId) => {
          requireMain(event);
          if (typeof localDocId !== "string" || !localDocId) {
            throw new Error("预览文档标识无效。");
          }
          const boot = await assertLocalDocumentPrincipal();
          const scope = {
            centerId: boot.centerId,
            principalId: boot.principalId,
          };
          const record = host.localDocuments.findById(scope, localDocId);
          if (!record || record.fileKind !== "html" || record.detached) {
            throw new Error("仅支持预览当前存在的本机 HTML 文件。");
          }
          const project = await application.call(
            "projects.get",
            { projectId: record.projectId },
            { identityGeneration: boot.csrfToken },
          );
          if (project.deletedAt) {
            throw new Error("项目已删除，不能预览本机文件。");
          }
          return localHtmlPreview.issue({
            centerId: boot.centerId,
            principalId: boot.principalId,
            identityGeneration: boot.csrfToken,
            localDocId: record.localDocId,
            entryPath: record.lastKnownPath,
          });
        },
      );
      ipcMain.handle(
        "local-documents:html-preview-close",
        async (event, token) => {
          requireMain(event);
          const boot = await assertLocalDocumentPrincipal().catch(() => null);
          if (!boot) return;
          localHtmlPreview.revoke(token, {
            centerId: boot.centerId,
            principalId: boot.principalId,
          });
        },
      );
      const notifyMenuLocalOpen = (channel) => {
        if (window && !window.isDestroyed()) {
          window.webContents.send(channel);
        }
      };
      Menu.setApplicationMenu(
        Menu.buildFromTemplate([
          ...(process.platform === "darwin"
            ? [
                {
                  label: app.name,
                  submenu: [
                    { role: "about" },
                    {
                      label: "检查更新…",
                      click: () => {
                        void desktopUpdater?.checkForUpdates({ manual: true });
                        notifyMenuLocalOpen("updater:menu-check");
                      },
                    },
                    { type: "separator" },
                    { role: "services" },
                    { type: "separator" },
                    { role: "hide" },
                    { role: "hideOthers" },
                    { role: "unhide" },
                    { type: "separator" },
                    { role: "quit" },
                  ],
                },
              ]
            : []),
          {
            label: "文件",
            submenu: [
              {
                label: "打开本机文件…",
                accelerator: "CmdOrCtrl+O",
                click: () => notifyMenuLocalOpen("local-documents:menu-open-file"),
              },
              {
                label: "打开本机目录…",
                accelerator: "CmdOrCtrl+Shift+O",
                click: () =>
                  notifyMenuLocalOpen("local-documents:menu-open-directory"),
              },
              { type: "separator" },
              process.platform === "darwin"
                ? { role: "close" }
                : { role: "quit" },
            ],
          },
          { role: "editMenu" },
          { role: "viewMenu" },
          { role: "windowMenu" },
        ]),
      );
      const startupWindow = createWindow();
      desktopUpdater?.start();
      return startupWindow;
    })
    .catch(async (error) => {
      await localEdgeRelay?.shutdown().catch(() => {});
      await localMobileBridge?.shutdown().catch(() => {});
      await managedRuntime?.shutdown().catch(() => {});
      await cloudEdgeManager?.shutdown().catch(() => {});
      await pendingLocalHost?.catch(() => {});
      const activeTarget = application?.current?.();
      if (activeTarget && activeTarget !== host?.connection) {
        await activeTarget.close();
      }
      if (host) await host.close();
      dialog.showErrorBox(
        "Morphz 启动失败",
        errorSummary(error) + "\n既有数据和配置未重置。",
      );
      app.quit();
    });
  const reopenMainWindow = () => {
    if (!application) return;
    // Activating an auxiliary picker must not bring the hidden app into the shot.
    if (capture.hiddenWindow) return;
    if (!window || window.isDestroyed()) void createWindow();
    else {
      if (window.isMinimized()) window.restore();
      if (!windowReady) return;
      window.show();
      window.focus();
    }
  };
  app.on("activate", reopenMainWindow);
  app.on("second-instance", reopenMainWindow);
  app.on("window-all-closed", () => {
    // Startup's hidden preference reader is not the application window. Its
    // destruction must not initiate shutdown while the Host is still opening.
    // Once a main window has existed, retain the normal non-macOS close policy.
    if (process.platform !== "darwin" && applicationWindowCreated) app.quit();
  });
  registerDesktopShutdown({
    app,
    hasApplication: () => Boolean(application),
    onHandle: (handle) => {
      desktopShutdown = handle;
    },
    close: async () => {
      desktopUpdater?.dispose();
      await localEdgeRelay?.shutdown().catch(() => {});
      await localMobileBridge?.shutdown().catch(() => {});
      await cloudEdgeManager?.shutdown();
      await pendingLocalHost?.catch(() => {});
      const activeTarget = application?.current?.();
      if (activeTarget && activeTarget !== host?.connection) {
        await activeTarget.close();
      }
      if (host) await host.close();
      await managedRuntime?.shutdown();
    },
    flush: async () => {
      const appSession = session.fromPartition(appPartition);
      appSession.flushStorageData();
      await appSession.cookies.flushStore();
    },
    prepareGuard: prepareNativeQuitGuard,
    reportFailure: (error) => {
      dialog.showErrorBox(
        "Morphz 尚未退出",
        "本机清理或保存未完成，退出已取消。既有数据和后台任务未重置。\n" +
          errorSummary(error),
      );
    },
  });
}

module.exports = {
  airGappedPartitionName,
  configureAirGappedSession,
  createControlledDesktopProxy,
  guardAirGappedWebContents,
};
