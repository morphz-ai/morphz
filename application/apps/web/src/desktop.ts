import type { SessionTargetFileReadRequest } from "../../../packages/core/src/session-target-files.js";
export type FileLinkAction = "open" | "reveal" | "download";
export type FileLinkRequest = Omit<
  SessionTargetFileReadRequest,
  "delivery" | "localOpenTargetId"
> | { path: string; targetId?: string };
export type DesktopAppearanceState = {
  revision: number;
  material: "sidebar" | "solid";
  active: boolean;
  reducedTransparency: boolean;
  highContrast: boolean;
};
import type { WritingFrame, WritingModels, WritingRequest } from "../../writing/public/app.mjs";
export type BrowserView = {
  pageId: string;
  surface: { partition: string; src: string };
  artifactId: string | null;
  projectId?: string;
  canGoBack?: boolean;
  canGoForward?: boolean;
  loading: boolean;
  epoch: string;
  url: string;
  title: string;
  granted: boolean;
  visible: boolean;
  error: string;
  agentAllowed?: boolean;
  paused?: boolean;
  operationId?: string | null;
};
export type BrowserStateFrame = {
  generation: number;
  sequence: number;
  pageId: string | null;
  value: BrowserView | null;
};
export type LocalAgentToolId =
  | "codex"
  | "claude-code"
  | "cursor"
  | "antigravity"
  | "claude-desktop"
  | "gemini-cli";

export type LocalAgentToolInfo = {
  id: LocalAgentToolId;
  name: string;
  kind: "agent" | "human";
  defaultRole: string;
  description: string;
  installed: boolean;
  configured: boolean;
  configuredTokenPrefix: string | null;
  configPath: string;
  method: "cli" | "json";
  outboundDriver: import("../../../packages/core/src/collaborators.js").CollaboratorOutboundDriver | null;
  outboundSupported: boolean;
  outboundCapabilityLabel: "双向协作" | "仅可连入";
  outboundNote: string;
};

export type PickedDirectoryItem = {
  id: string;
  name: string;
  path: string;
};

export type PickedDirectoryBatch = {
  selectionId: string;
  items: PickedDirectoryItem[];
};

declare global {
  interface Window {
    morphzDesktop?: {
      armComputerPicture?: () => Promise<string>;
      application?: {
        invoke(
          request: import("../../../packages/core/src/application-api.js").ApplicationInvocation,
        ): Promise<
          import("../../../packages/core/src/application-api.js").ApplicationReply
        >;
        openSessionFile?(
          request: import("../../../packages/core/src/application-api.js").ApplicationInvocation,
          intent: FileLinkAction,
        ): Promise<
          import("../../../packages/core/src/application-api.js").ApplicationReply
        >;
        cancel(id: string): void;
        subscribe(
          id: string,
          scope:
            | {
                projectId: string;
                conversationId: string;
                discussionId?: string;
                kind?: "platform";
              }
            | import("../../../packages/core/src/workspace-changes.js").WorkspaceChangeScope
            | import("../../../packages/core/src/runtime-status-stream.js").RuntimeStatusScope
            | import("../../../packages/core/src/comment-discussions.js").DiscussionReplyNoticeScope
            | import("zod").infer<
                typeof import("../../../packages/core/src/terminal.js").terminalChangeScopeSchema
              >
            | import("../../../packages/core/src/workspace-changes.js").ChannelEventsScope
            | import("../../../packages/core/src/workspace-changes.js").MonitorEventsScope,
          generation: string,
        ): Promise<void>;
        unsubscribe(id: string): void;
        onStream(
          callback: (event: {
            id: string;
            closed?: boolean;
            value?:
              | import("../../../packages/core/src/live-conversation.js").ConversationStream
              | import("../../../packages/core/src/workspace-changes.js").WorkspaceChange
              | import("../../../packages/core/src/runtime-status-stream.js").RuntimeStatusFrame
              | import("../../../packages/core/src/comment-discussions.js").DiscussionReplyNotices
              | import("../../../packages/core/src/terminal.js").TerminalChange
              | import("../../../packages/core/src/channels.js").ChannelLiveEvent
              | import("../../../packages/core/src/monitor.js").MonitorLiveEvent;
          }) => void,
        ): () => void;
      };
      scriptExports?: {
        save(request: {
          centerId: string;
          principalId: string;
          contentId: string;
          productionId: string;
          exportId: string;
        }): Promise<
          | { status: "cancelled"; exportId: string }
          | {
              status: "saved";
              exportId: string;
              filename: string;
              bytes: number;
              sha256: string;
              warning?: "temporary-file-cleanup-failed";
            }
        >;
      };
      writing?: {
        settings(generation: string): Promise<WritingModels>;
        request(generation: string, kind: "complete" | "review", input: WritingRequest): Promise<void>;
        cancel(generation: string, id: string): void;
        onFrame(callback: (frame: WritingFrame) => void): () => void;
      };
      messageImages?: {
        copy(request: {
          centerId: string;
          principalId: string;
          createdAt: string;
          pictures: { mime: "image/png"; data: string }[];
        }): Promise<{ status: "copied"; count: number }>;
        save(request: {
          centerId: string;
          principalId: string;
          createdAt: string;
          pictures: { mime: "image/png"; data: string }[];
        }): Promise<{ status: "saved" | "cancelled"; count: number }>;
      };
      collaborators?: {
        discoverTools(): Promise<LocalAgentToolInfo[]>;
        connectTool(
          request:
            | {
                toolId: LocalAgentToolId;
                token: string;
                serverUrl?: string;
              }
            | {
                toolId: LocalAgentToolId;
                reuseExistingToken: true;
                expectedTokenPrefix: string;
                serverUrl?: string;
              },
        ): Promise<{
          toolId: LocalAgentToolId;
          configPath: string;
          method: "cli" | "file";
        }>;
        disconnectTool(request: {
          toolId: LocalAgentToolId;
        }): Promise<{ toolId: LocalAgentToolId; configPath: string }>;
      };
      appearance?: {
        setMode(
          mode: "system" | "light" | "dark",
        ): Promise<DesktopAppearanceState>;
        onChange(callback: (state: DesktopAppearanceState) => void): () => void;
      };
      openExternal?(url: string): Promise<void>;
      openRuntimeDashboard?(): Promise<void>;
      macOS?: boolean;
      platform?: "darwin" | "win32" | "linux" | string;
      fileLinkMenu?(
        link: FileLinkRequest,
        generation: string,
      ): Promise<FileLinkAction | null>;
      openLocalFile?(path: string, reveal?: boolean): Promise<{ action: "opened" | "revealed" }>;
      localDocuments?: {
        choose(
          projectId: string,
          kind: "file" | "directory",
        ): Promise<import("../../../packages/core/src/local-documents.js").LocalDocumentOpenResult | null>;
        openLink(request: {
          projectId: string;
          path: string;
          dirLocalDocId?: string;
        }): Promise<import("../../../packages/core/src/local-documents.js").LocalDocumentOpenResult>;
        openDrop(
          projectId: string,
          file: File,
        ): Promise<import("../../../packages/core/src/local-documents.js").LocalDocumentOpenResult | null>;
        rebindChoose(
          localDocId: string,
        ): Promise<import("../../../packages/core/src/local-documents.js").LocalDocumentOpenResult | null>;
        revealInFileManager(
          path: string,
          isDirectory?: boolean,
        ): Promise<{ action: "revealed" }>;
        openWithDefaultApp(
          path: string,
        ): Promise<{ action: "opened" | "revealed" }>;
        showContextMenu(options: {
          path?: string;
          isDirectory?: boolean;
          canOpenInMorphz?: boolean;
          canOpenDefault?: boolean;
          canPromote?: boolean;
          inLibrary?: boolean;
          isDetached?: boolean;
          locale?: string;
        }): Promise<
          | "open"
          | "reveal"
          | "open-default"
          | "copy-path"
          | "promote"
          | "remove-from-library"
          | "rebind"
          | null
        >;
        openHtmlPreview(
          localDocId: string,
        ): Promise<{ token: string; url: string }>;
        closeHtmlPreview(token: string): Promise<void>;
        onMenuOpenFile(callback: () => void): () => void;
        onMenuOpenDirectory(callback: () => void): () => void;
      };
      composerFiles?: {
        isTransientFile?(file: File): boolean;
        stage(
          scope: { projectId: string; conversationId: string },
          generation: string,
          files: File[],
        ): Promise<{
          kind: "machine";
          targetId: string;
          path: string;
          name: string;
          /** Only regular files can be converted to message attachments. */
          source?: string;
        }[]>;
        upload(
          scope: { projectId: string; conversationId: string },
          generation: string,
          source: string,
        ): Promise<import("../../../packages/core/src/model.js").InputAttachment>;
        stageDraft(
          scope: { projectId: string; conversationId: string },
          generation: string,
          key: string,
          name: string,
          content: string,
        ): Promise<{
          kind: "machine";
          targetId: string;
          path: string;
          name: string;
        }>;
        readDraft(
          scope: { projectId: string; conversationId: string },
          generation: string,
          key: string,
        ): Promise<{ content: string; mtimeMs: number } | null>;
        clearDraft(
          scope: { projectId: string; conversationId: string },
          generation: string,
          key: string,
        ): Promise<void>;
      };
      signalStartupReady?: () => void;
      updater?: {
        state(): Promise<DesktopUpdateState>;
        check(): Promise<DesktopUpdateState>;
        install(): Promise<DesktopUpdateState>;
        onState(callback: (state: DesktopUpdateState) => void): () => void;
        onMenuCheck(callback: () => void): () => void;
      };
      directories?: {
        pick?: () => Promise<PickedDirectoryBatch | null>;
        commitSelection?: (
          selections: { selectionId: string; itemIds: string[] }[],
          projectId: string,
          conversationId?: string | null,
        ) => Promise<
          import("../../../packages/core/src/local-files.js").DirectoryGrant[]
        >;
        discardSelection?: (selectionIds: string[]) => Promise<void>;
        choose(
          projectId: string,
          conversationId?: string | null,
        ): Promise<
          | import("../../../packages/core/src/local-files.js").DirectoryGrant[]
          | null
        >;
        choosePrincipal?(): Promise<
          | import("../../../packages/core/src/local-files.js").DirectoryGrant[]
          | null
        >;
      };
      files?: {
        choose(
          projectId: string,
          kind: "file" | "directory",
        ): Promise<
          | import("../../../packages/core/src/local-files.js").LocalFileView
          | null
        >;
        read(request: {
          projectId: string;
          grantId: string;
          path: string;
        }): Promise<
          import("../../../packages/core/src/local-files.js").LocalFileView
        >;
        revoke(request: { projectId: string; grantId: string }): Promise<void>;
      };
      capture: {
        select(options?: {
          hideWindow?: boolean;
        }): Promise<{ mime: "image/png"; data: string } | null>;
        cancel(): Promise<void>;
      };
      voice: {
        requestMicrophone(): Promise<boolean>;
        cancelMicrophone(): Promise<void>;
      };
      browser: {
        agentAccess?(generation: string, enabled?: boolean): Promise<boolean>;
        hasTasksDriver?(): Promise<boolean>;
        tasks?(projectId: string): Promise<void>;
        open(
          target: string | { projectId: string; url: string },
        ): Promise<BrowserView>;
        state(): Promise<BrowserView | null>;
        onState?(callback: (frame: BrowserStateFrame) => void): () => void;
        navigate(pageId: string, url: string): Promise<BrowserView>;
        control(
          pageId: string,
          action:
            | "grant"
            | "takeover"
            | "back"
            | "forward"
            | "reload",
          operationId?: string,
        ): Promise<BrowserView>;
        visibility(pageId: string, visible: boolean): Promise<void>;
        onInput?(callback: () => void): () => void;
        onShortcut?(
          callback: (payload: {
            action: "focus-address" | "reload";
            pageId?: string;
          }) => void,
        ): () => void;
        onSelection?(
          callback: (
            selection: null | {
              text: string;
              title: string;
              url: string;
              projectId: string;
              pageId: string;
              epoch: string;
              point: { x: number; y: number };
              viewport: { width: number; height: number };
              anchor: import("../../../packages/core/src/text-quotes.js").TextQuote["anchor"];
            },
          ) => void,
        ): () => void;
        reveal?(
          pageId: string,
          request: {
            url: string;
            text: string;
            anchor?: import("../../../packages/core/src/text-quotes.js").TextQuote["anchor"];
          },
        ): Promise<{ found: boolean }>;
        close(pageId: string): Promise<void>;
      };
      cloud?: {
        initialWelcomePending?: boolean;
        state(): Promise<DesktopCloudState>;
        onState(callback: (state: DesktopCloudState) => void): () => void;
        refreshState(accountId?: string): Promise<DesktopCloudState>;
        loginProviders?(): Promise<{
          providers: Array<{
            id: string;
            label: string;
            authProtocol?: string;
            supportsPkce?: boolean;
            supportsExplicitBind?: boolean;
          }>;
          emailOtpEnabled: boolean;
        }>;
        startLogin(options?: {
          prompt?: "select_account";
          provider?: string;
        }): Promise<DesktopCloudState>;
        listIdentities?(accountId?: string): Promise<{
          identities: DesktopCloudIdentitySummary[];
          availableProviders: Array<{ id: string; label: string }>;
          emailOtpEnabled: boolean;
        }>;
        startBindIdentity?(
          provider: string,
          accountId?: string,
        ): Promise<{ authorizeUrl: string; provider: string }>;
        sendBindEmailOtp?(
          email: string,
          accountId?: string,
        ): Promise<{
          ok: true;
          expiresInSeconds: number;
          resendAfterSeconds: number;
          maskedEmail: string;
        }>;
        verifyBindEmailOtp?(
          email: string,
          code: string,
          accountId?: string,
        ): Promise<{ user: DesktopCloudAccountInfo; alreadyLinked: boolean }>;
        unlinkIdentity?(
          provider: string,
          subject: string,
          accountId?: string,
        ): Promise<{ ok: true; identities: DesktopCloudIdentitySummary[] }>;
        cancelLogin(): Promise<DesktopCloudState>;
        redeemInvite(code: string, accountId?: string): Promise<DesktopCloudState>;
        logout(accountId?: string): Promise<DesktopCloudState>;
        switchMode(
          mode: "local" | "cloud",
          accountId?: string,
        ): Promise<DesktopCloudState>;
        switchAccount?(accountId: string): Promise<DesktopCloudState>;
        listAgents?(
          options?: { includeArchived?: boolean },
          accountId?: string,
        ): Promise<CloudAgentListResponse>;
        createAgent?(
          input?: {
            title?: string;
            customAgentId?: string;
            provider?: string;
            region?: string;
            spec?: string;
          },
          accountId?: string,
        ): Promise<{ agent: CloudAgentSummary; quota?: CloudAgentQuota | null }>;
        updateAgent?(
          agentId: string,
          patch: { title?: string; setDefault?: boolean; archived?: boolean },
          accountId?: string,
        ): Promise<{ ok?: boolean; agent?: CloudAgentSummary; defaultAgentId?: string }>;
        deleteAgent?(
          agentId: string,
          accountId?: string,
        ): Promise<{ ok?: boolean; deletedAgentId?: string; defaultAgentId?: string; quota?: CloudAgentQuota | null }>;
        switchAgent?(
          agentId: string,
          accountId?: string | null,
          options?: { reload?: boolean; enterCloud?: boolean },
        ): Promise<DesktopCloudState>;
        uploadPreflight?(): Promise<LocalAgentUploadPreflight>;
        uploadState?(): Promise<LocalAgentUploadState>;
        onUploadState?(callback: (state: LocalAgentUploadState) => void): () => void;
        startLocalUpload?(options?: {
          mode?: "create" | "overwrite";
          targetAgentId?: string | null;
          title?: string;
          provider?: string;
          region?: string;
          includeModelConfig?: boolean;
          includeChannels?: boolean;
          accountId?: string | null;
        }): Promise<LocalAgentUploadState>;
        cancelLocalUpload?(): Promise<LocalAgentUploadState>;
        completeWelcome?(choice: "local" | "cloud"): Promise<DesktopCloudState>;
        setTourCompleted?(completed: boolean): Promise<DesktopCloudState>;
        setEdgeEnabled(
          enabled: boolean,
          accountId?: string,
        ): Promise<DesktopCloudState>;
        chooseEdgeWorkspace(accountId?: string): Promise<DesktopCloudState>;
        setEdgeLockWorkspace(
          locked: boolean,
          accountId?: string,
        ): Promise<DesktopCloudState>;
        takeOverEdge(): Promise<DesktopCloudState>;
        listEdgeNodes(
          cursor?: string,
          accountId?: string,
        ): Promise<CloudEdgeNodesPage>;
        getSandboxStatus(): Promise<CloudSandboxStatus>;
        sandboxAction(
          action: "enable" | "wake" | "checkpoint" | "disable",
          body?: { instance_type?: string; reset?: boolean },
        ): Promise<CloudSandboxStatus>;
        createEdgePairing(options?: {
          expires_in_seconds?: number;
          node_name?: string;
          workspace?: string;
        }): Promise<{
          code: string;
          expiresAt: string;
          serverUrl: string;
          agentId: string;
          installScriptUrl?: string;
          installCommand?: string;
          foregroundCommand?: string;
          cliCommand?: string;
        }>;
        renameEdgeNode(
          nodeId: string,
          name: string | null,
          accountId?: string,
        ): Promise<{ nodeId: string; name: string | null }>;
        revokeEdgeNode(
          nodeId?: string,
          expectedRevision?: number,
          accountId?: string,
        ): Promise<DesktopCloudState>;
        listEdgeLocalLeases(): Promise<DesktopEdgeLocalLease[]>;
        revokeEdgeLocalLease(leaseId: string): Promise<DesktopEdgeLocalLease[]>;
      };
      localEdge?: {
        state(): Promise<DesktopLocalEdgeState>;
        onState(callback: (state: DesktopLocalEdgeState) => void): () => void;
        setEnabled(enabled: boolean): Promise<DesktopLocalEdgeState>;
        setPreferredHost(host: string | null): Promise<DesktopLocalEdgeState>;
        refreshHosts(): Promise<DesktopLocalEdgeState>;
        createPairing(options?: {
          expires_in_seconds?: number;
          serverUrl?: string;
        }): Promise<{
          code: string;
          expiresAt: string;
          serverUrl: string;
          agentId: string;
          installScriptUrl?: string;
        }>;
        listNodes(cursor?: string): Promise<LocalEdgeNodesPage>;
        revokeNode(
          nodeId: string,
          expectedRevision: number,
        ): Promise<{ removed: boolean; nodeId: string }>;
      };
      localMobile?: {
        state(): Promise<DesktopLocalMobileState>;
        onState(callback: (state: DesktopLocalMobileState) => void): () => void;
        onPaired?(callback: (event: LocalMobilePairedEvent) => void): () => void;
        setEnabled(enabled: boolean): Promise<DesktopLocalMobileState>;
        setWebEnabled(enabled: boolean): Promise<DesktopLocalMobileState>;
        setPreferredHost(host: string | null): Promise<DesktopLocalMobileState>;
        refreshHosts(): Promise<DesktopLocalMobileState>;
        createPairing(options?: {
          collaboratorId?: string | null;
          collaboratorName?: string | null;
          serverUrl?: string | null;
        }): Promise<LocalMobilePairingResult>;
        createWebPairing(options?: {
          collaboratorId?: string | null;
          collaboratorName?: string | null;
          serverUrl?: string | null;
        }): Promise<LocalMobileWebPairingResult>;
        listDevices(): Promise<LocalMobileDevicesSnapshot>;
        revokeDevice(tokenId: string): Promise<unknown>;
      };
    };
  }
}

export type DesktopLocalMobileState = {
  available: boolean;
  enabled: boolean;
  running: boolean;
  listeningPort: number | null;
  preferredHost: string | null;
  selectedHost: string | null;
  serverUrl: string | null;
  webAvailable?: boolean;
  webEnabled?: boolean;
  webRunning?: boolean;
  webListeningPort?: number | null;
  webUrl?: string | null;
  serverName: string;
  certFingerprint: string | null;
  certNotAfter: string | null;
  hosts: DesktopLocalEdgeHost[];
  error: string | null;
};

export type LocalMobilePairingResult = {
  pairingUri: string;
  code: string;
  serverUrl: string;
  serverName: string;
  certFingerprint: string;
  expiresAt: string;
  ttlSeconds: number;
  principalId: string;
  collaboratorId: string | null;
};

export type LocalMobileWebPairingResult = {
  pairingUrl: string;
  code: string;
  webUrl: string;
  serverName: string;
  expiresAt: string;
  ttlSeconds: number;
  principalId: string;
  collaboratorId: string | null;
};

export type LocalMobilePairedEvent = {
  kind: "web" | "native";
  tokenId: string;
  deviceName: string;
  collaboratorName: string | null;
  pairedAt: string;
};

export type LocalMobileDeviceSummary = {
  tokenId: string;
  kind?: "web" | "native";
  name: string;
  tokenPrefix: string;
  collaboratorId: string | null;
  collaboratorName: string | null;
  status: string;
  lastUsedAt: string | null;
  createdAt: string;
  revokedAt: string | null;
};

export type LocalMobileDevicesSnapshot = {
  devices: LocalMobileDeviceSummary[];
  collaborators: { id: string; name: string; kind: string }[];
  currentPrincipalId: string;
  currentDisplayName: string;
};

export type DesktopLocalEdgeHost = {
  address: string;
  interfaceName: string;
  kind: "lan" | "tailscale" | "vpn" | "other";
  label: string;
  recommended: boolean;
};

export type DesktopLocalEdgeState = {
  available: boolean;
  enabled: boolean;
  running: boolean;
  port: number | null;
  listeningPort: number | null;
  preferredHost: string | null;
  selectedHost: string | null;
  serverUrl: string | null;
  hosts: DesktopLocalEdgeHost[];
  error: string | null;
};

export type LocalEdgeNodeSummary = {
  id: string;
  revision?: number;
  name?: string | null;
  status?: string | null;
  platform?: string | null;
  last_seen_at?: string | null;
  created_at?: string | null;
  revoked_at?: string | null;
};

export type LocalEdgeNodesPage = {
  nextCursor: string | null;
  nodes: LocalEdgeNodeSummary[];
};

export type DesktopEdgeStateKind =
  | "off"
  | "paired_stopped"
  | "managed_online"
  | "attached_external"
  | "pairing"
  | "downloading"
  | "error";

export type DesktopCloudEdgeConfig = {
  enabled: boolean;
  workspaceDir: string;
  lockWorkspace: boolean;
  credentialPath: string | null;
};

export type DesktopUpdateStatus =
  | "disabled"
  | "idle"
  | "checking"
  | "downloading"
  | "ready"
  | "up_to_date"
  | "error";

export type DesktopUpdateState = {
  supported: boolean;
  enabled: boolean;
  disabledReason: string | null;
  currentVersion: string;
  feedUrl: string | null;
  status: DesktopUpdateStatus;
  availableVersion: string | null;
  releaseName: string | null;
  releaseNotes: string | null;
  releaseDate: string | null;
  lastCheckedAt: string | null;
  error: string | null;
  installing: boolean;
};

export type DesktopCloudEdgeState = {
  enabled: boolean;
  state: DesktopEdgeStateKind;
  nodeId: string | null;
  targetId: string | null;
  workspaceDir: string;
  lockWorkspace: boolean;
  credentialPath: string | null;
  binaryPath: string | null;
  holderPid: number | null;
  holderOwner: string | null;
  holderWorkspace: string | null;
  error: string | null;
};

export type DesktopCloudIdentitySummary = {
  provider: string;
  subject: string;
  subjectKind?: "unionid" | "openid";
  displayHandle: string | null;
  displayName: string | null;
  avatarUrl: string | null;
  linkedAt: string;
  lastUsedAt: string;
};

export type DesktopCloudAccountInfo = {
  userId?: string;
  githubLogin: string | null;
  githubId: number | null;
  displayName?: string | null;
  primaryProvider?: string;
  identities?: DesktopCloudIdentitySummary[];
  inviteRequired: boolean;
  workspaceAgentId: string;
};

export type CloudAgentQuota = {
  maxAgents: number;
  usedAgents: number;
  usedCreatedAgents?: number;
  maxImportedAgents?: number;
  usedImportedAgents?: number;
  maxSandboxes?: number;
  sandboxEnabled?: boolean;
  allowedSandboxInstanceTypes?: string[];
};

export type CloudAgentSummary = {
  agentId: string;
  title: string;
  provider?: string;
  region?: string;
  spec?: string;
  status?: string;
  sourceKind?: "cloud_created" | "local_imported" | string;
  isDefault?: boolean;
  archived?: boolean;
  archivedAt?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
  cellNamespace?: string | null;
};

export type CloudAgentListResponse = {
  agents: CloudAgentSummary[];
  defaultAgentId: string | null;
  activeAgentId?: string | null;
  quota: CloudAgentQuota | null;
};

export type LocalAgentUploadPreflight = {
  available: boolean;
  unavailableReason: string | null;
  dataDir: string;
  centerDir: string;
  runtimeDir: string;
  defaultTitle: string;
  breakdown: {
    conversationsAndMemoryBytes: number;
    documentsAndWorkspaceBytes: number;
    attachmentsBytes: number;
    modelConfigBytes: number;
    channelsBytes: number;
    totalRawBytes: number;
    estimatedArchiveBytes: number;
  };
  hasModelConfig: boolean;
  hasChannels: boolean;
  activeChannelCount: number;
  activeChannels: string[];
  schemaInfo: {
    namespace: string | null;
    ownerPrincipalId: string | null;
    identityMode: string | null;
    runtimeMaxMigration: string | null;
    platformSchemaVersion: number;
  } | null;
};

export type LocalAgentUploadState = {
  uploading: boolean;
  uploadId: string | null;
  agentId: string | null;
  mode: "create" | "overwrite" | null;
  title: string | null;
  stage:
    | "idle"
    | "snapshotting"
    | "compressing"
    | "preparing"
    | "uploading_parts"
    | "committing"
    | "restoring"
    | "booting"
    | "ready"
    | "failed"
    | "aborted"
    | string;
  progressPct: number;
  uploadedBytes: number;
  totalBytes: number;
  speedBytesPerSec: number;
  etaSeconds: number | null;
  errorCode: string | null;
  errorMessage: string | null;
  rolledBack: boolean;
  agent: CloudAgentSummary | null;
};

export type DesktopCloudAccountSummary = {
  id: string;
  account: DesktopCloudAccountInfo;
  activeAgentId?: string | null;
  defaultAgentId?: string | null;
  quota?: CloudAgentQuota | null;
  expiresAt: string | null;
  edge: DesktopCloudEdgeConfig;
};

export type DesktopCloudState = {
  mode: "local" | "cloud";
  lockedToArgs: boolean;
  hasSession: boolean;
  activeAccountId?: string | null;
  activeAgentId?: string | null;
  defaultAgentId?: string | null;
  quota?: CloudAgentQuota | null;
  welcomeCompleted?: boolean;
  tourCompleted?: boolean;
  workspaceOrigin: string;
  cloudApiOrigin: string;
  account: DesktopCloudAccountInfo | null;
  accounts?: DesktopCloudAccountSummary[];
  loginFlow: {
    state: string;
    userCode: string;
    authorizeUrl: string;
    expiresAt: string;
  } | null;
  edge: DesktopCloudEdgeState;
  error: string | null;
};

export type DesktopEdgeLocalLease = {
  id: string;
  principal_id: string;
  agent_id: string;
  session_id: string;
  thread_id: string;
  scope: string;
  scope_id: string;
  target_id: string;
  capability: string;
  capabilities: string[];
  issued_at: string;
  expires_at: string;
  revoked_at: string | null;
};

export type CloudEdgeNodeSummary = {
  id: string;
  revision?: number;
  name?: string | null;
  status?: string | null;
  platform?: string | null;
  last_seen_at?: string | null;
  created_at?: string | null;
  revoked_at?: string | null;
};

export type CloudSandboxQuota = {
  sandboxEnabled: boolean;
  maxSandboxes: number;
  allowedSandboxInstanceTypes: string[];
};

export type CloudSandboxStatus = {
  available: boolean;
  enabled: boolean;
  running: boolean;
  nodeId: string | null;
  instanceType?: string | null;
  lastError?: string | null;
  quota?: CloudSandboxQuota;
};

export type CloudEdgeNodesPage = {
  agentId?: string;
  serverUrl?: string;
  sandboxNodeId?: string | null;
  nextCursor?: string | null;
  nodes: CloudEdgeNodeSummary[];
};
