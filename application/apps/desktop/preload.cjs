const { contextBridge, ipcRenderer, webUtils } = require("electron");
const hasApplicationBridge = process.argv.includes(
  "--morphz-application-bridge",
);
const initialWelcomePending =
  hasApplicationBridge && process.argv.includes("--morphz-welcome-pending");

if (initialWelcomePending && typeof document !== "undefined") {
  const markWelcomeSurface = () => {
    const root = document.documentElement;
    if (!root) return false;
    root.dataset.welcomePending = "true";
    root.style.backgroundColor = "#000000";
    return true;
  };
  if (!markWelcomeSurface()) {
    window.addEventListener("DOMContentLoaded", markWelcomeSurface, {
      once: true,
    });
  }
}

async function invokeComposerFiles(channel, ...args) {
  const reply = await ipcRenderer.invoke(channel, ...args);
  if (reply.error) throw new Error(reply.error);
  return reply.value;
}

function isTransientLocalDropPath(filePath) {
  if (typeof filePath !== "string" || !filePath) return false;
  const normalized = filePath.replace(/\\/g, "/");
  return (
    /(?:^|\/)(?:private\/)?var\/folders\/[^/]+\/[^/]+\/T\/TemporaryItems\//i.test(
      normalized,
    ) ||
    /(?:^|\/)TemporaryItems\/NSIRD_[^/]+\//i.test(normalized) ||
    /(?:^|\/)T\/com\.apple\.screencaptureui(?:\.|\/|$)/i.test(normalized)
  );
}

// Explicit methods only: no raw IPC, Node, filesystems, paths or shell execution.
contextBridge.exposeInMainWorld(
  "morphzDesktop",
  Object.freeze({
    // Only an explicitly trusted application entry opts in. The main process
    // selects local business calls or the private remote HTTP adapter.
    armComputerPicture: () => ipcRenderer.invoke("computer:picture"),
    application: process.argv.includes("--morphz-application-bridge")
      ? Object.freeze({
          invoke: (request) =>
            ipcRenderer.invoke("application:invoke", request),
          openSessionFile: (request, intent) =>
            ipcRenderer.invoke("application:open-session-file", request, intent),
          cancel: (id) => ipcRenderer.send("application:cancel", id),
          subscribe: (id, scope, generation) =>
            ipcRenderer.invoke("application:subscribe", id, scope, generation),
          unsubscribe: (id) => ipcRenderer.send("application:unsubscribe", id),
          onStream: (callback) => {
            const receive = (_event, value) => callback(value);
            ipcRenderer.on("application:stream", receive);
            return () =>
              ipcRenderer.removeListener("application:stream", receive);
          },
        })
      : undefined,
    scriptExports: process.argv.includes("--morphz-application-bridge")
      ? Object.freeze({
          save: (request) => ipcRenderer.invoke("script-exports:save", request),
        })
      : undefined,
    writing: process.argv.includes("--morphz-application-bridge")
      ? Object.freeze({
          settings: (generation) => ipcRenderer.invoke("writing:settings", generation),
          request: (generation, kind, input) =>
            ipcRenderer.invoke("writing:request", generation, kind, input),
          cancel: (generation, id) =>
            ipcRenderer.send("writing:cancel", generation, id),
          onFrame: (callback) => {
            const receive = (_event, value) => callback(value);
            ipcRenderer.on("writing:frame", receive);
            return () => ipcRenderer.removeListener("writing:frame", receive);
          },
        })
      : undefined,
    messageImages: process.argv.includes("--morphz-application-bridge")
      ? Object.freeze({
          copy: (request) => ipcRenderer.invoke("message-images:copy", request),
          save: (request) => ipcRenderer.invoke("message-images:save", request),
        })
      : undefined,
    collaborators: hasApplicationBridge
      ? Object.freeze({
          discoverTools: () => ipcRenderer.invoke("collaborators:discover-tools"),
          connectTool: (request) =>
            ipcRenderer.invoke("collaborators:connect-tool", request),
          disconnectTool: (request) =>
            ipcRenderer.invoke("collaborators:disconnect-tool", request),
        })
      : undefined,
    appearance: Object.freeze({
      setMode: (mode) => ipcRenderer.invoke("appearance:mode", mode),
      onChange: (callback) => {
        const receive = (_event, state) => callback(state);
        ipcRenderer.on("appearance:changed", receive);
        return () => ipcRenderer.removeListener("appearance:changed", receive);
      },
    }),
    openExternal: (url) => ipcRenderer.invoke("open-external", url),
    openRuntimeDashboard: () => ipcRenderer.invoke("open-runtime-dashboard"),
    macOS: process.platform === "darwin",
    platform: process.platform,
    fileLinkMenu: (link, generation) =>
      ipcRenderer.invoke("file-link-menu", link, generation),
    openLocalFile: (path, reveal) => ipcRenderer.invoke("open-local-file", path, reveal === true),
    localDocuments: hasApplicationBridge
      ? Object.freeze({
          choose: (projectId, kind) =>
            ipcRenderer.invoke("local-documents:choose", projectId, kind),
          openLink: (request) =>
            ipcRenderer.invoke("local-documents:open-link", request),
          openDrop: (projectId, file) => {
            try {
              const filePath = webUtils.getPathForFile(file);
              if (!filePath || isTransientLocalDropPath(filePath)) {
                return Promise.resolve(null);
              }
              return ipcRenderer.invoke(
                "local-documents:open-drop",
                projectId,
                filePath,
              );
            } catch {
              return Promise.resolve(null);
            }
          },
          rebindChoose: (localDocId) =>
            ipcRenderer.invoke("local-documents:rebind-choose", localDocId),
          revealInFileManager: (path, isDirectory) =>
            ipcRenderer.invoke(
              "local-documents:reveal",
              path,
              isDirectory === true,
            ),
          openWithDefaultApp: (path) =>
            ipcRenderer.invoke("local-documents:open-default", path),
          showContextMenu: (options) =>
            ipcRenderer.invoke("local-documents:context-menu", options),
          openHtmlPreview: (localDocId) =>
            ipcRenderer.invoke("local-documents:html-preview-open", localDocId),
          closeHtmlPreview: (token) =>
            ipcRenderer.invoke("local-documents:html-preview-close", token),
          onMenuOpenFile: (callback) => {
            const receive = () => callback();
            ipcRenderer.on("local-documents:menu-open-file", receive);
            return () =>
              ipcRenderer.removeListener(
                "local-documents:menu-open-file",
                receive,
              );
          },
          onMenuOpenDirectory: (callback) => {
            const receive = () => callback();
            ipcRenderer.on("local-documents:menu-open-directory", receive);
            return () =>
              ipcRenderer.removeListener(
                "local-documents:menu-open-directory",
                receive,
              );
          },
        })
      : undefined,
    composerFiles: hasApplicationBridge
      ? Object.freeze({
          isTransientFile: (file) => {
            try {
              return isTransientLocalDropPath(webUtils.getPathForFile(file));
            } catch {
              return false;
            }
          },
          stage: (scope, generation, files) =>
            invokeComposerFiles(
              "composer-files:stage",
              scope,
              generation,
              files.map((file) => ({
                path: webUtils.getPathForFile(file),
                name: file.name,
                mime: file.type,
              })),
            ),
          upload: (scope, generation, source) =>
            invokeComposerFiles(
              "composer-files:upload",
              scope,
              generation,
              source,
            ),
          stageDraft: (scope, generation, key, name, content) =>
            invokeComposerFiles(
              "composer-files:stage-draft",
              scope,
              generation,
              key,
              name,
              content,
            ),
          readDraft: (scope, generation, key) =>
            invokeComposerFiles(
              "composer-files:read-draft",
              scope,
              generation,
              key,
            ),
          clearDraft: (scope, generation, key) =>
            invokeComposerFiles(
              "composer-files:clear-draft",
              scope,
              generation,
              key,
            ),
        })
      : undefined,
    capture: Object.freeze({
      select: (options) => ipcRenderer.invoke("capture:select", options),
      cancel: () => ipcRenderer.invoke("capture:cancel"),
    }),
    voice: Object.freeze({
      requestMicrophone: () => ipcRenderer.invoke("voice:microphone"),
      cancelMicrophone: () => ipcRenderer.invoke("voice:cancel-microphone"),
    }),
    browser: Object.freeze({
      agentAccess: (generation, enabled) =>
        ipcRenderer.invoke("browser:agentAccess", generation, enabled),
      hasTasksDriver: () => ipcRenderer.invoke("browser:tasks", null),
      tasks: (projectId) => ipcRenderer.invoke("browser:tasks", projectId),
      open: (artifactId) => ipcRenderer.invoke("browser:open", artifactId),
      state: () => ipcRenderer.invoke("browser:state"),
      onState: (callback) => {
        const receive = (_event, frame) => callback(frame);
        ipcRenderer.on("browser:changed", receive);
        return () => ipcRenderer.removeListener("browser:changed", receive);
      },
      navigate: (pageId, url) =>
        ipcRenderer.invoke("browser:navigate", pageId, url),
      control: (pageId, action, operationId) =>
        ipcRenderer.invoke("browser:control", pageId, action, operationId),
      visibility: (pageId, visible) =>
        ipcRenderer.invoke("browser:visibility", pageId, visible),
      onInput: (callback) => {
        const receive = () => callback();
        ipcRenderer.on("browser:input", receive);
        return () => ipcRenderer.removeListener("browser:input", receive);
      },
      onShortcut: (callback) => {
        const receive = (_event, payload) => callback(payload);
        ipcRenderer.on("browser:shortcut", receive);
        return () => ipcRenderer.removeListener("browser:shortcut", receive);
      },
      onSelection: (callback) => {
        const receive = (_event, selection) => callback(selection);
        ipcRenderer.on("browser:selection", receive);
        return () => ipcRenderer.removeListener("browser:selection", receive);
      },
      reveal: (pageId, request) =>
        ipcRenderer.invoke("browser:reveal", pageId, request),
      close: (pageId) => ipcRenderer.invoke("browser:close", pageId),
    }),
    directories: Object.freeze({
      pick: () => ipcRenderer.invoke("directories:pick"),
      commitSelection: (selections, projectId, conversationId) =>
        ipcRenderer.invoke(
          "directories:commitSelection",
          selections,
          projectId,
          conversationId ?? null,
        ),
      discardSelection: (selectionIds) =>
        ipcRenderer.invoke("directories:discardSelection", selectionIds),
      choose: (projectId, conversationId) =>
        ipcRenderer.invoke(
          "directories:choose",
          projectId,
          conversationId ?? null,
        ),
      choosePrincipal: () => ipcRenderer.invoke("directories:choosePrincipal"),
    }),
    files: Object.freeze({
      choose: (projectId, kind) =>
        ipcRenderer.invoke("files:choose", projectId, kind),
      read: (request) => ipcRenderer.invoke("files:read", request),
      revoke: (request) => ipcRenderer.invoke("files:revoke", request),
    }),
    cloud: hasApplicationBridge
      ? Object.freeze({
          initialWelcomePending,
          state: () => ipcRenderer.invoke("cloud:state"),
          onState: (callback) => {
            const receive = (_event, state) => callback(state);
            ipcRenderer.on("cloud:changed", receive);
            return () => ipcRenderer.removeListener("cloud:changed", receive);
          },
          refreshState: (accountId) =>
            ipcRenderer.invoke("cloud:refresh-state", accountId),
          loginProviders: () => ipcRenderer.invoke("cloud:login-providers"),
          startLogin: (options) => ipcRenderer.invoke("cloud:start-login", options),
          listIdentities: (accountId) =>
            ipcRenderer.invoke("cloud:list-identities", accountId),
          startBindIdentity: (provider, accountId) =>
            ipcRenderer.invoke("cloud:start-bind-identity", provider, accountId),
          sendBindEmailOtp: (email, accountId) =>
            ipcRenderer.invoke("cloud:send-bind-email-otp", email, accountId),
          verifyBindEmailOtp: (email, code, accountId) =>
            ipcRenderer.invoke("cloud:verify-bind-email-otp", email, code, accountId),
          unlinkIdentity: (provider, subject, accountId) =>
            ipcRenderer.invoke("cloud:unlink-identity", provider, subject, accountId),
          cancelLogin: () => ipcRenderer.invoke("cloud:cancel-login"),
          redeemInvite: (code, accountId) =>
            ipcRenderer.invoke("cloud:redeem-invite", code, accountId),
          logout: (accountId) => ipcRenderer.invoke("cloud:logout", accountId),
          switchMode: (mode, accountId) =>
            ipcRenderer.invoke("cloud:switch-mode", mode, accountId),
          switchAccount: (accountId) =>
            ipcRenderer.invoke("cloud:switch-account", accountId),
          listAgents: (options, accountId) =>
            ipcRenderer.invoke("cloud:list-agents", options, accountId),
          createAgent: (input, accountId) =>
            ipcRenderer.invoke("cloud:create-agent", input, accountId),
          updateAgent: (agentId, patch, accountId) =>
            ipcRenderer.invoke("cloud:update-agent", agentId, patch, accountId),
          deleteAgent: (agentId, accountId) =>
            ipcRenderer.invoke("cloud:delete-agent", agentId, accountId),
          switchAgent: (agentId, accountId, options) =>
            ipcRenderer.invoke("cloud:switch-agent", agentId, accountId, options),
          uploadPreflight: () => ipcRenderer.invoke("cloud:upload-preflight"),
          uploadState: () => ipcRenderer.invoke("cloud:upload-state"),
          onUploadState: (callback) => {
            const receive = (_event, state) => callback(state);
            ipcRenderer.on("cloud:upload-changed", receive);
            return () => ipcRenderer.removeListener("cloud:upload-changed", receive);
          },
          startLocalUpload: (options) =>
            ipcRenderer.invoke("cloud:upload-start", options),
          cancelLocalUpload: () => ipcRenderer.invoke("cloud:upload-cancel"),
          completeWelcome: (choice) =>
            ipcRenderer.invoke("cloud:complete-welcome", choice),
          setTourCompleted: (completed) =>
            ipcRenderer.invoke("cloud:set-tour-completed", completed),
          setEdgeEnabled: (enabled, accountId) =>
            ipcRenderer.invoke("cloud:set-edge-enabled", enabled, accountId),
          chooseEdgeWorkspace: (accountId) =>
            ipcRenderer.invoke("cloud:choose-edge-workspace", accountId),
          setEdgeLockWorkspace: (locked, accountId) =>
            ipcRenderer.invoke("cloud:set-edge-lock-workspace", locked, accountId),
          takeOverEdge: () => ipcRenderer.invoke("cloud:take-over-edge"),
          listEdgeNodes: (cursor, accountId) =>
            ipcRenderer.invoke("cloud:list-edge-nodes", cursor, accountId),
          getSandboxStatus: () => ipcRenderer.invoke("cloud:sandbox-status"),
          sandboxAction: (action, body) =>
            ipcRenderer.invoke("cloud:sandbox-action", action, body),
          createEdgePairing: (options) =>
            ipcRenderer.invoke("cloud:create-edge-pairing", options),
          renameEdgeNode: (nodeId, name, accountId) =>
            ipcRenderer.invoke("cloud:rename-edge-node", nodeId, name, accountId),
          revokeEdgeNode: (nodeId, expectedRevision, accountId) =>
            ipcRenderer.invoke("cloud:revoke-edge-node", nodeId, expectedRevision, accountId),
          listEdgeLocalLeases: () =>
            ipcRenderer.invoke("cloud:list-edge-local-leases"),
          revokeEdgeLocalLease: (leaseId) =>
            ipcRenderer.invoke("cloud:revoke-edge-local-lease", leaseId),
        })
      : undefined,
    localEdge: hasApplicationBridge
      ? Object.freeze({
          state: () => ipcRenderer.invoke("local-edge:state"),
          onState: (callback) => {
            const receive = (_event, state) => callback(state);
            ipcRenderer.on("local-edge:changed", receive);
            return () =>
              ipcRenderer.removeListener("local-edge:changed", receive);
          },
          setEnabled: (enabled) =>
            ipcRenderer.invoke("local-edge:set-enabled", enabled),
          setPreferredHost: (host) =>
            ipcRenderer.invoke("local-edge:set-preferred-host", host),
          refreshHosts: () => ipcRenderer.invoke("local-edge:refresh-hosts"),
          createPairing: (options) =>
            ipcRenderer.invoke("local-edge:create-pairing", options),
          listNodes: (cursor) =>
            ipcRenderer.invoke("local-edge:list-nodes", cursor),
          revokeNode: (nodeId, expectedRevision) =>
            ipcRenderer.invoke(
              "local-edge:revoke-node",
              nodeId,
              expectedRevision,
            ),
        })
      : undefined,
    localMobile: hasApplicationBridge
      ? Object.freeze({
          state: () => ipcRenderer.invoke("local-mobile:state"),
          onState: (callback) => {
            const receive = (_event, state) => callback(state);
            ipcRenderer.on("local-mobile:changed", receive);
            return () =>
              ipcRenderer.removeListener("local-mobile:changed", receive);
          },
          onPaired: (callback) => {
            const receive = (_event, payload) => callback(payload);
            ipcRenderer.on("local-mobile:paired", receive);
            return () =>
              ipcRenderer.removeListener("local-mobile:paired", receive);
          },
          setEnabled: (enabled) =>
            ipcRenderer.invoke("local-mobile:set-enabled", enabled),
          setWebEnabled: (enabled) =>
            ipcRenderer.invoke("local-mobile:set-web-enabled", enabled),
          setPreferredHost: (host) =>
            ipcRenderer.invoke("local-mobile:set-preferred-host", host),
          refreshHosts: () => ipcRenderer.invoke("local-mobile:refresh-hosts"),
          createPairing: (options) =>
            ipcRenderer.invoke("local-mobile:create-pairing", options),
          createWebPairing: (options) =>
            ipcRenderer.invoke("local-mobile:create-web-pairing", options),
          listDevices: () => ipcRenderer.invoke("local-mobile:list-devices"),
          revokeDevice: (tokenId) =>
            ipcRenderer.invoke("local-mobile:revoke-device", tokenId),
        })
      : undefined,
    signalStartupReady: hasApplicationBridge
      ? () => ipcRenderer.send("desktop:startup-ready")
      : undefined,
    updater: hasApplicationBridge
      ? Object.freeze({
          state: () => ipcRenderer.invoke("updater:state"),
          check: () => ipcRenderer.invoke("updater:check"),
          install: () => ipcRenderer.invoke("updater:install"),
          onState: (callback) => {
            const receive = (_event, state) => callback(state);
            ipcRenderer.on("updater:changed", receive);
            return () =>
              ipcRenderer.removeListener("updater:changed", receive);
          },
          onMenuCheck: (callback) => {
            const receive = () => callback();
            ipcRenderer.on("updater:menu-check", receive);
            return () =>
              ipcRenderer.removeListener("updater:menu-check", receive);
          },
        })
      : undefined,
  }),
);
