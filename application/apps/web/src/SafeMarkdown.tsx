import {
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type ReactNode,
  type MouseEvent,
} from "react";
import { scopeCloudApiUrl } from "./cloud-workspace-agent.js";
import { parseResourceAddress } from "../../../packages/core/src/resource-address.js";
import { resourceNames, useResourceActions } from "./resource-actions.js";
import Markdown from "react-markdown";
import { MarkdownTable } from "./MarkdownTable.js";
import { MarkdownTextBlock } from "./MarkdownTextBlock.js";
import { Button } from "./components/ui/index.js";
import { t, useLocale } from "./i18n/index.js";
import { RemoteFilePreviewModal } from "./RemoteFilePreviewModal.js";
import {
  browserFilePreview,
  type BrowserFilePreview,
} from "./browser-file-preview.js";
import { browserNodeId } from "../../../packages/core/src/execution-files.js";
import {
  markdownRemarkPlugins,
  normalizeMathDelimiters,
} from "./markdown-parsing.js";
import { preserveMarkdownLineBreaks } from "./markdown-line-breaks.js";
import { useMarkdownMathPlugins } from "./markdown-math-registry.js";
import { omitRepeatedDocumentTitle } from "./document-presentation.js";
import {
  attachmentLink,
  contentLink,
  localFileLink,
  relativeFileLink,
  resolveWorkspaceFileLink,
  targetFileLink,
  contentReferenceLinks,
  resourceLinkError,
  sessionPermissionsReadScope,
} from "./resource-links.js";
import {
  applicationCall,
  applicationIdentity,
  fileLinkMenu,
  openSessionFile,
} from "./application-transport.js";
import type { FileLinkAction } from "./desktop.js";
import {
  sessionPermissionsSnapshotSchema,
  type SessionExecutionTarget,
  type SessionPermissionsRead,
} from "../../../packages/core/src/session-permissions.js";
import type { SessionTargetFileResult } from "../../../packages/core/src/session-target-files.js";
import type { Workspace } from "../../../packages/core/src/model.js";
import type { PlatformContent } from "./platform-client.js";
import {
  advanceStreamText,
  streamingTextPlugin,
  STREAM_TEXT_DURATION,
  type StreamTextState,
} from "./streaming-text.js";
type MarkdownResourceScope = SessionPermissionsRead & {
  threadId?: string;
  rootTurnId?: string;
  browserWorkspace?: { centerId: string; principalId: string };
};
type OpenLinkedFile = (request: {
  path: string;
  intent?: FileLinkAction;
  targetId?: string;
}) => Promise<"revealed" | void>;

function sessionLink(
  scope: MarkdownResourceScope,
  path: string,
  targetId?: string,
) {
  return {
    ...sessionPermissionsReadScope(scope),
    path,
    ...(targetId ? { targetId } : {}),
    ...(scope.threadId ? { threadId: scope.threadId } : {}),
    ...(scope.rootTurnId ? { rootTurnId: scope.rootTurnId } : {}),
  };
}
const getRevealNotice = () => t("conversation.markdown.revealNotice");
const noPreviewTargets: readonly SessionExecutionTarget[] = [];
const SAFE_INLINE_IMAGE_EXTS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".bmp",
  ".ico",
  ".avif",
]);
const SAFE_INLINE_IMAGE_MEDIA_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/bmp",
  "image/x-icon",
  "image/avif",
]);
const SESSION_IMAGE_CACHE_MAX_ITEMS = 48;
const SESSION_IMAGE_CACHE_MAX_BYTES = 32 * 1024 * 1024;
type CachedSessionImage = { identity: string; blob: Blob; sizeBytes: number };
const sessionImageCache = new Map<string, CachedSessionImage>();
let sessionImageCacheBytes = 0;

function hasSafeInlineImageExt(filePath: string): boolean {
  const leaf = filePath.split(/[\\/]/).pop() ?? "";
  const dot = leaf.lastIndexOf(".");
  if (dot <= 0) return false;
  return SAFE_INLINE_IMAGE_EXTS.has(leaf.slice(dot).toLowerCase());
}

function baseImageMime(mediaType: string): string {
  return (
    mediaType.split(";")[0]?.trim().toLowerCase() ?? "application/octet-stream"
  );
}

function pruneSessionImageCacheForIdentity(currentIdentity: string) {
  for (const [key, entry] of sessionImageCache) {
    if (entry.identity !== currentIdentity) {
      sessionImageCache.delete(key);
      sessionImageCacheBytes = Math.max(
        0,
        sessionImageCacheBytes - entry.sizeBytes,
      );
    }
  }
}

function readCachedSessionImage(
  key: string,
  currentIdentity: string,
): CachedSessionImage | null {
  pruneSessionImageCacheForIdentity(currentIdentity);
  return sessionImageCache.get(key) ?? null;
}

function writeCachedSessionImage(key: string, entry: CachedSessionImage) {
  pruneSessionImageCacheForIdentity(entry.identity);
  if (entry.sizeBytes > SESSION_IMAGE_CACHE_MAX_BYTES) return;
  const existing = sessionImageCache.get(key);
  if (existing) {
    sessionImageCache.delete(key);
    sessionImageCacheBytes = Math.max(
      0,
      sessionImageCacheBytes - existing.sizeBytes,
    );
  }
  while (
    sessionImageCache.size >= SESSION_IMAGE_CACHE_MAX_ITEMS ||
    sessionImageCacheBytes + entry.sizeBytes > SESSION_IMAGE_CACHE_MAX_BYTES
  ) {
    const oldestKey = sessionImageCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = sessionImageCache.get(oldestKey);
    sessionImageCache.delete(oldestKey);
    if (oldest) {
      sessionImageCacheBytes = Math.max(
        0,
        sessionImageCacheBytes - oldest.sizeBytes,
      );
    }
  }
  sessionImageCache.set(key, entry);
  sessionImageCacheBytes += entry.sizeBytes;
}

const MarkdownScope = createContext<{
  state: Workspace;
  catalog?: readonly PlatformContent[];
  onOpen: (id: string, revision?: number) => void;
  copyable: boolean;
  streaming: boolean;
  resourceScope?: MarkdownResourceScope;
  openRemoteFile?: OpenLinkedFile;
} | null>(null);
type MarkdownSpanProps = ComponentPropsWithoutRef<"span"> & {
  node?: { properties?: Record<string, unknown> };
};

function StreamTextSpan({
  children,
  at,
  offset,
  className,
  ...rest
}: Omit<MarkdownSpanProps, "node"> & { at: number; offset: number }) {
  const element = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const elapsed = Date.now() - at;
    const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
    const reduced = () =>
      motion.matches ||
      document.documentElement.dataset.appMotion === "reduce";
    if (
      !element.current ||
      !Number.isFinite(at) ||
      elapsed >= STREAM_TEXT_DURATION ||
      reduced()
    )
      return;
    const animation = element.current.animate(
      [
        { opacity: 0.12, filter: "blur(2.4px)" },
        { opacity: 1, filter: "blur(0px)" },
      ],
      { duration: STREAM_TEXT_DURATION, easing: "ease-out", fill: "both" },
    );
    // Reconstructed Markdown nodes resume their original reveal; never flash
    // old text on a formatting change or a concurrent token update.
    animation.currentTime = Math.max(0, elapsed);
    const reduce = () => {
      if (reduced()) animation.cancel();
    };
    motion.addEventListener("change", reduce);
    window.addEventListener("morphz:motion-preference-changed", reduce);
    return () => {
      motion.removeEventListener("change", reduce);
      window.removeEventListener("morphz:motion-preference-changed", reduce);
      animation.cancel();
    };
  }, [at, offset]);
  const combinedClassName = className
    ? `${className} stream-text-reveal`
    : "stream-text-reveal";
  return (
    <span
      {...rest}
      ref={element}
      className={combinedClassName}
      data-stream-at={at}
    >
      {children}
    </span>
  );
}

const markdownComponents = {
  pre: function MarkdownPre({ children }: { children?: ReactNode }) {
    const scope = useContext(MarkdownScope)!;
    return (
      <MarkdownTextBlock copyable={scope.copyable}>
        {children}
      </MarkdownTextBlock>
    );
  },
  span: function MarkdownSpan({
    children,
    node,
    className,
    ...rest
  }: MarkdownSpanProps) {
    const at = Number(node?.properties?.["data-stream-at"]);
    if (!Number.isFinite(at)) {
      return (
        <span className={className} {...rest}>
          {children}
        </span>
      );
    }
    const offset = Number(node?.properties?.["data-stream-offset"]);
    return (
      <StreamTextSpan at={at} offset={offset} className={className} {...rest}>
        {children}
      </StreamTextSpan>
    );
  },
  table: MarkdownTable,
  a: function MarkdownLink({
    href,
    children,
  }: {
    href?: string;
    children?: ReactNode;
  }) {
    const scope = useContext(MarkdownScope)!;
    return (
      <Link key={href} href={href} {...scope}>
        {children}
      </Link>
    );
  },
  img: function MarkdownImage({
    src,
    alt,
  }: {
    src?: string | Blob;
    alt?: string;
  }) {
    const scope = useContext(MarkdownScope)!;
    const url = typeof src === "string" ? src : "";
    return <Picture key={url} src={url} alt={alt} {...scope} />;
  },
};

export function webURL(value: string): string | null {
  try {
    const url = new URL(value);
    return ["https:", "http:"].includes(url.protocol) &&
      !url.username &&
      !url.password
      ? url.href
      : null;
  } catch {
    return null;
  }
}
export function objectLink(value: string): string | null {
  return contentLink(value)?.id ?? null;
}

function isAuthFailure(cause: unknown): boolean {
  if (!cause || typeof cause !== "object") return false;
  const status = (cause as { status?: unknown }).status;
  return status === 401 || status === 403;
}

function isPathInsideRoot(localPath: string, workspaceRoot: string): boolean {
  const rawRoot = workspaceRoot.replace(/\\/g, "/");
  const root = rawRoot === "/" ? "/" : rawRoot.replace(/\/+$/u, "");
  const normalized = localPath.replace(/\\/g, "/").replace(/\/+$/u, "");
  const prefix = root === "/" ? "/" : `${root}/`;
  return (
    root.length > 0 && (normalized === root || normalized.startsWith(prefix))
  );
}

async function readLocalEligibilityPermissions(
  scope: MarkdownResourceScope,
  allowRemoteFallback: boolean,
) {
  try {
    return sessionPermissionsSnapshotSchema.parse(
      await applicationCall(
        "session-permissions.read",
        sessionPermissionsReadScope(scope),
      ),
    );
  } catch (cause) {
    if (allowRemoteFallback && !isAuthFailure(cause)) {
      return null;
    }
    throw cause;
  }
}

function Link({
  href = "",
  children,
  onOpen,
  resourceScope,
  openRemoteFile,
}: {
  href?: string;
  children: ReactNode;
  state: Workspace;
  catalog?: readonly PlatformContent[];
  onOpen: (id: string, revision?: number) => void;
  resourceScope?: MarkdownResourceScope;
  openRemoteFile?: OpenLinkedFile;
}) {
  useLocale();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const actions = useResourceActions();
  const legacy = contentLink(href);
  const target = parseResourceAddress(href) ?? (legacy && { kind: "content" as const, ...legacy });
  const attachmentUri = attachmentLink(href);
  const targetFile = targetFileLink(href);
  const path = localFileLink(href);
  const relative = relativeFileLink(href);
  const activateLink = async (event: MouseEvent<HTMLButtonElement>) => {
    const contextMenu = event.type === "contextmenu";
    const menu = window.morphzDesktop?.fileLinkMenu;
    if (contextMenu) {
      if (
        !menu ||
        target ||
        browserNodeId.safeParse(targetFile?.targetId).success
      )
        return;
      event.preventDefault();
      event.stopPropagation();
    } else if (
      event.button !== 0 ||
      (event.ctrlKey && window.morphzDesktop?.macOS && !target)
    ) {
      return;
    }
    if (busy) return;
    const eventTarget = event.currentTarget;
    setBusy(true);
    setError("");
    try {
      if (target?.kind === "content") await onOpen(target.id, target.revision);
      else if (target) {
        if (!actions)
          throw new Error(t("conversation.markdown.openInWorkspace"));
        await actions.open(target);
      }
      else {
        const identity = applicationIdentity();
        const requestedPath = attachmentUri ?? targetFile?.path ?? path ?? relative!;
        const explicitTargetId = attachmentUri ? undefined : targetFile?.targetId;
        const choice = contextMenu
          ? await fileLinkMenu(
              resourceScope
                ? sessionLink(resourceScope, requestedPath, explicitTargetId)
                : { path: requestedPath, targetId: explicitTargetId },
            )
          : "open";
        if (
          !choice ||
          !eventTarget.isConnected ||
          identity !== applicationIdentity()
        )
          return;
        const reveal = choice === "reveal";
        if (attachmentUri) {
          if (!resourceScope || !openRemoteFile)
            throw new Error(t("conversation.markdown.missingSource"));
          await openRemoteFile({
            path: attachmentUri,
            intent: choice,
          });
          return;
        }
        // When running inside local Desktop, left-clicking (or choosing "open"
        // from the context menu) on a local file/directory link opens it right
        // inside Morphz's central canvas rather than kicking the user to Finder.
        // Right-clicking and choosing "reveal" stays on the OS file manager.
        if (
          !reveal &&
          (path || targetFile?.path) &&
          (!explicitTargetId || explicitTargetId === "target-default") &&
          window.morphzDesktop?.localDocuments &&
          actions?.openLocalDocument
        ) {
          const cloudState = window.morphzDesktop.cloud
            ? await window.morphzDesktop.cloud.state().catch(() => null)
            : null;
          if (cloudState?.mode !== "cloud") {
            const candidate = targetFile?.path ?? path!;
            await actions.openLocalDocument({
              path: candidate,
              projectId: resourceScope?.projectId,
            });
            return;
          }
        }
        // Even an absolute path can be remote. Use the same session route
        // for the menu and its action. A standalone native path bridge has
        // no session resolver and handles only unqualified local paths.
        if (
          resourceScope?.threadId ||
          resourceScope?.rootTurnId ||
          (resourceScope &&
            (contextMenu ||
              (path && window.morphzDesktop?.application?.openSessionFile)))
        ) {
          if (!openRemoteFile)
            throw new Error(t("conversation.markdown.verifyNodeFailed"));
          // An explicit link can name the source, not override it.
          // Runtime accepts the target only if it agrees with the thread.
          const action = await openRemoteFile({
            path: requestedPath,
            intent: choice,
            targetId: explicitTargetId,
          });
          if (!reveal && action === "revealed") setError(getRevealNotice());
          return;
        }
        const targetRelative = targetFile
          ? relativeFileLink(targetFile.path)
          : relative;
        const targetAbsPath = targetFile
          ? targetRelative
            ? undefined
            : targetFile.path
          : path;
        if (window.morphzDesktop?.openLocalFile) {
          let localPath = targetAbsPath;
          let canOpenLocally = true;
          const cloudState = window.morphzDesktop.cloud
            ? await window.morphzDesktop.cloud.state().catch(() => null)
            : null;
          const inCloudMode = cloudState?.mode === "cloud";
          const hasLocalCloudEdge = Boolean(
            inCloudMode &&
            cloudState &&
            (cloudState.edge.state === "managed_online" ||
              cloudState.edge.state === "attached_external") &&
            cloudState.edge.targetId,
          );

          if (explicitTargetId) {
            const edgeIsLocalMatch =
              hasLocalCloudEdge &&
              cloudState?.edge.targetId === explicitTargetId;
            const localHostMatch =
              !inCloudMode && explicitTargetId === "target-default";
            if (!edgeIsLocalMatch && !localHostMatch) {
              canOpenLocally = false;
            } else if (resourceScope) {
              const permissions = await readLocalEligibilityPermissions(
                resourceScope,
                Boolean(openRemoteFile),
              );
              if (!permissions) {
                canOpenLocally = false;
              } else {
                const matchedTarget = permissions.targets.find(
                  (item) => item.id === explicitTargetId,
                );
                const effectiveRoot =
                  matchedTarget?.workspaceRoot ??
                  (permissions.workspace.targetId === explicitTargetId
                    ? permissions.workspace.workspaceRoot
                    : null);
                if (
                  permissions.scope.projectId !== resourceScope.projectId ||
                  permissions.scope.conversationId !==
                    resourceScope.conversationId ||
                  !effectiveRoot
                ) {
                  canOpenLocally = false;
                } else if (targetRelative) {
                  localPath = resolveWorkspaceFileLink(
                    targetRelative,
                    effectiveRoot,
                  );
                  if (!localPath) {
                    throw new Error(
                      t("conversation.markdown.invalidRelativePath"),
                    );
                  }
                } else if (
                  localPath &&
                  !isPathInsideRoot(localPath, effectiveRoot)
                ) {
                  canOpenLocally = false;
                }
              }
            } else if (targetRelative) {
              canOpenLocally = false;
            }
          } else if (targetRelative || inCloudMode) {
            if (!resourceScope) {
              throw new Error(
                inCloudMode
                  ? t("conversation.markdown.cloudMissingSource")
                  : t("conversation.markdown.relativeMissingSource"),
              );
            }
            if (inCloudMode && !hasLocalCloudEdge && openRemoteFile) {
              canOpenLocally = false;
            } else {
              const permissions = await readLocalEligibilityPermissions(
                resourceScope,
                Boolean(openRemoteFile),
              );
              if (!permissions) {
                canOpenLocally = false;
              } else {
                const allowedLocalTarget = !inCloudMode
                  ? permissions.workspace.targetId === "target-default"
                  : Boolean(
                      hasLocalCloudEdge &&
                      permissions.workspace.targetId ===
                        cloudState?.edge.targetId,
                    );
                if (
                  permissions.scope.projectId !== resourceScope.projectId ||
                  permissions.scope.conversationId !==
                    resourceScope.conversationId ||
                  !permissions.workspace.ready ||
                  !allowedLocalTarget ||
                  !permissions.workspace.workspaceRoot
                ) {
                  canOpenLocally = false;
                } else if (targetRelative) {
                  localPath = resolveWorkspaceFileLink(
                    targetRelative,
                    permissions.workspace.workspaceRoot,
                  );
                  if (!localPath) {
                    throw new Error(
                      t("conversation.markdown.invalidRelativePath"),
                    );
                  }
                } else if (
                  localPath &&
                  !isPathInsideRoot(
                    localPath,
                    permissions.workspace.workspaceRoot,
                  )
                ) {
                  canOpenLocally = false;
                }
              }
            }
          }
          if (canOpenLocally && localPath) {
            // Routing chose this local file. Preserve its own failure
            // instead of silently reading the same path on another node.
            if (
              !reveal &&
              !inCloudMode &&
              window.morphzDesktop?.localDocuments &&
              actions?.openLocalDocument
            ) {
              await actions.openLocalDocument({
                path: localPath,
                projectId: resourceScope?.projectId,
              });
              return;
            }
            const result = await window.morphzDesktop.openLocalFile(
              localPath,
              reveal,
            );
            if (!reveal && result.action === "revealed")
              setError(getRevealNotice());
            return;
          }
          if (resourceScope && openRemoteFile) {
            const action = await openRemoteFile({
              path: requestedPath,
              intent: choice,
              targetId: explicitTargetId,
            });
            if (!reveal && action === "revealed") setError(getRevealNotice());
            return;
          }
          throw new Error(t("conversation.markdown.noNodeOrProxy"));
        }
        if (resourceScope && openRemoteFile) {
          await openRemoteFile({
            path: requestedPath,
            intent: choice,
            ...(explicitTargetId ? { targetId: explicitTargetId } : {}),
          });
          return;
        }
        if (!window.morphzDesktop)
          throw new Error(t("conversation.markdown.missingSource"));
        throw new Error(t("conversation.markdown.desktopRestartFile"));
      }
    } catch (cause) {
      setError(resourceLinkError(cause));
    } finally {
      setBusy(false);
    }
  };
  if (target || attachmentUri || targetFile || path || relative)
    return (
      <>
        <Button
          unstyled
          className={`inline-object-link${attachmentUri || targetFile || path || relative ? " markdown-file-link" : ""}`}
          aria-busy={busy || undefined}
          disabled={busy}
          title={
            target
              ? target.kind === "content"
                ? t("conversation.markdown.openContent", {
                    revision: target.revision ? ` · v${target.revision}` : "",
                  })
                : t("conversation.markdown.openResource", {
                    kind: resourceNames[target.kind],
                  })
              : attachmentUri
                ? resourceScope &&
                  (typeof window === "undefined" || !window.morphzDesktop)
                  ? t("conversation.markdown.previewOrDownload", {
                      path: attachmentUri,
                    })
                  : t("conversation.markdown.openFile", {
                      path: attachmentUri,
                    })
              : targetFile
                ? resourceScope &&
                  (typeof window === "undefined" || !window.morphzDesktop)
                  ? t("conversation.markdown.previewOrDownload", {
                      path: targetFile.path,
                    })
                  : t("conversation.markdown.openFile", {
                      path: targetFile.path,
                    })
                : resourceScope &&
                    (typeof window === "undefined" || !window.morphzDesktop)
                  ? t("conversation.markdown.previewOrDownload", {
                      path: relative ?? path ?? "",
                    })
                  : relative
                    ? t("conversation.markdown.openWorkspaceFile", {
                        path: relative,
                      })
                    : t("conversation.markdown.openFile", { path: path ?? "" })
          }
          onClick={activateLink}
          onContextMenu={activateLink}
        >
          {children}
        </Button>
        {error && (
          <small className="markdown-link-error" role="alert">
            {error}
          </small>
        )}
      </>
    );
  const url = webURL(href);
  if (!url)
    return (
      <span title={t("conversation.markdown.unsupportedLink")}>
        {children}
      </span>
    );
  return (
    <>
      <a
        className="markdown-link"
        href={url}
        target="_blank"
        rel="noopener noreferrer"
        title={t("conversation.markdown.openInBrowser")}
        onClick={async (e) => {
          if (!window.morphzDesktop) return;
          e.preventDefault();
          try {
            if (!window.morphzDesktop.openExternal)
              throw new Error(t("conversation.markdown.desktopRestartLink"));
            await window.morphzDesktop.openExternal(url);
            setError("");
          } catch (cause) {
            setError(resourceLinkError(cause));
          }
        }}
      >
        {children}
      </a>
      {error && (
        <small className="markdown-link-error" role="alert">
          {error}
        </small>
      )}
    </>
  );
}

function SessionImage({
  alt: altProp,
  requestedPath,
  targetId,
  isAttachment = false,
  resourceScope,
  openRemoteFile,
  streaming,
}: {
  alt?: string;
  requestedPath: string;
  targetId?: string;
  isAttachment?: boolean;
  resourceScope: MarkdownResourceScope;
  openRemoteFile?: OpenLinkedFile;
  streaming: boolean;
}) {
  useLocale();
  const alt = altProp ?? t("conversation.markdown.imageAltDefault");
  const hostRef = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(false);
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [nonBitmapFile, setNonBitmapFile] = useState<{ name: string } | null>(
    null,
  );
  const [error, setError] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);

  const scopeProjectId = resourceScope.projectId;
  const scopeConversationId = resourceScope.conversationId;
  const scopeThreadId = resourceScope.threadId;
  const scopeRootTurnId = resourceScope.rootTurnId;
  const browserCenterId = resourceScope.browserWorkspace?.centerId;
  const browserPrincipalId = resourceScope.browserWorkspace?.principalId;

  useEffect(() => {
    setBlobUrl(null);
    setNonBitmapFile(null);
    setError(null);
  }, [
    scopeProjectId,
    scopeConversationId,
    scopeThreadId,
    scopeRootTurnId,
    browserCenterId,
    browserPrincipalId,
    requestedPath,
    targetId,
    isAttachment,
  ]);

  useEffect(() => {
    if (visible) return;
    if (typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }
    const element = hostRef.current;
    if (!element) {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: "240px" },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [visible, blobUrl, error]);

  useEffect(() => {
    if (!visible || streaming) return;
    let active = true;
    let createdUrl: string | null = null;
    const controller = new AbortController();
    const identity = applicationIdentity();
    const cacheKey = `${identity}|${scopeProjectId}|${scopeConversationId}|${scopeThreadId ?? ""}|${scopeRootTurnId ?? ""}|${targetId ?? ""}|${requestedPath}`;

    const setObjectUrl = (blob: Blob) => {
      if (!active || controller.signal.aborted) return;
      createdUrl = URL.createObjectURL(blob);
      setError(null);
      setBlobUrl(createdUrl);
    };

    const cached = readCachedSessionImage(cacheKey, identity);
    if (cached && reloadToken === 0) {
      setObjectUrl(cached.blob);
      return () => {
        active = false;
        controller.abort();
        if (createdUrl) URL.revokeObjectURL(createdUrl);
      };
    }

    const scope: MarkdownResourceScope = {
      projectId: scopeProjectId,
      conversationId: scopeConversationId,
      ...(scopeThreadId ? { threadId: scopeThreadId } : {}),
      ...(scopeRootTurnId ? { rootTurnId: scopeRootTurnId } : {}),
      ...(browserCenterId && browserPrincipalId
        ? {
            browserWorkspace: {
              centerId: browserCenterId,
              principalId: browserPrincipalId,
            },
          }
        : {}),
    };
    const browserTarget = browserNodeId.safeParse(targetId).data;

    void (async () => {
      try {
        if (browserTarget && (!browserCenterId || !browserPrincipalId)) {
          throw new Error(t("conversation.markdown.viewImageOriginBrowser"));
        }
        const file: SessionTargetFileResult | BrowserFilePreview = browserTarget
          ? await browserFilePreview(
              {
                centerId: browserCenterId!,
                principalId: browserPrincipalId!,
                projectId: scopeProjectId,
                conversationId: scopeConversationId,
              },
              { path: requestedPath, targetId: browserTarget },
            )
          : ((await applicationCall(
              "session-files.read",
              sessionLink(scope, requestedPath, targetId),
              { signal: controller.signal },
            )) as SessionTargetFileResult);
        if (
          !active ||
          controller.signal.aborted ||
          applicationIdentity() !== identity
        ) {
          return;
        }
        const mime = baseImageMime(file.mediaType);
        if (!SAFE_INLINE_IMAGE_MEDIA_TYPES.has(mime)) {
          if (isAttachment) {
            setBlobUrl(null);
            setError(null);
            setNonBitmapFile({ name: file.name });
            return;
          }
          throw new Error(t("conversation.markdown.bitmapOnly"));
        }
        const blob =
          "blob" in file
            ? file.blob.slice(0, file.blob.size, mime)
            : new Blob([new Uint8Array(file.bytes)], { type: mime });
        if (blob.size <= 0) {
          throw new Error(t("conversation.markdown.emptyImage"));
        }
        writeCachedSessionImage(cacheKey, {
          identity,
          blob,
          sizeBytes: blob.size,
        });
        setObjectUrl(blob);
      } catch (cause) {
        if (
          !active ||
          controller.signal.aborted ||
          applicationIdentity() !== identity
        ) {
          return;
        }
        setBlobUrl(null);
        setError(resourceLinkError(cause));
      }
    })();

    return () => {
      active = false;
      controller.abort();
      if (createdUrl) URL.revokeObjectURL(createdUrl);
    };
  }, [
    visible,
    streaming,
    reloadToken,
    scopeProjectId,
    scopeConversationId,
    scopeThreadId,
    scopeRootTurnId,
    browserCenterId,
    browserPrincipalId,
    requestedPath,
    targetId,
    isAttachment,
  ]);

  if (blobUrl) {
    const img = (
      <img
        src={blobUrl}
        alt={alt}
        className="markdown-session-image"
        loading="lazy"
        onError={() => {
          setBlobUrl(null);
          setError(t("conversation.markdown.imageDisplayFailed"));
        }}
      />
    );
    if (!openRemoteFile) return img;
    return (
      <Button
        type="button"
        variant="ghost"
        className="markdown-session-image-button h-auto p-0 bg-transparent hover:bg-transparent"
        aria-label={t("conversation.markdown.viewImageAria", { alt })}
        title={t("conversation.markdown.previewOrOpenTitle", {
          path: requestedPath,
        })}
        onClick={() =>
          void openRemoteFile({
            path: requestedPath,
            targetId,
            intent: "open",
          })
        }
      >
        {img}
      </Button>
    );
  }

  if (nonBitmapFile) {
    if (openRemoteFile) {
      return (
        <Button
          unstyled
          className="inline-object-link markdown-file-link"
          title={nonBitmapFile.name}
          onClick={() =>
            void openRemoteFile({
              path: requestedPath,
              intent: "open",
            })
          }
        >
          {t("conversation.markdown.viewImageText", { alt })}
        </Button>
      );
    }
    return (
      <span className="muted" title={nonBitmapFile.name}>
        {t("conversation.markdown.viewImageText", { alt })}
      </span>
    );
  }

  if (error) {
    return (
      <span className="markdown-session-image-error muted" title={error}>
        <span>{t("conversation.markdown.imageUnavailable", { alt })}</span>
        {openRemoteFile && (
          <Button
            type="button"
            variant="link"
            size="xs"
            onClick={() => {
              setError(null);
              setReloadToken((n) => n + 1);
            }}
          >
            {t("conversation.markdown.retry")}
          </Button>
        )}
      </span>
    );
  }

  return (
    <span
      ref={hostRef}
      className="markdown-session-image-placeholder"
      data-session-image={requestedPath}
    >
      {alt}
    </span>
  );
}

function Picture({
  src = "",
  alt: altProp,
  state,
  catalog = [],
  onOpen,
  resourceScope,
  openRemoteFile,
  streaming = false,
}: {
  src?: string;
  alt?: string;
  state: Workspace;
  catalog?: readonly PlatformContent[];
  onOpen: (id: string, revision?: number) => void;
  resourceScope?: MarkdownResourceScope;
  openRemoteFile?: OpenLinkedFile;
  streaming?: boolean;
}) {
  useLocale();
  const alt = altProp ?? t("conversation.markdown.imageAltDefault");
  const [failed, setFailed] = useState(false);
  const target = contentLink(src);
  const id = target?.id;
  if (target?.revision !== undefined)
    return (
      <Link href={src} state={state} catalog={catalog} onOpen={onOpen}>
        {t("conversation.markdown.viewImageText", { alt })}
      </Link>
    );
  const artifact = state.artifacts.find((a) => a.id === id);
  const asset =
    /^\/api\/assets\/([a-zA-Z0-9_-]+)$/.exec(src)?.[1] ??
    (artifact?.content.kind === "image" ? artifact.content.assetId : null);
  const accessible =
    asset &&
    state.artifacts.some(
      (a) => a.content.kind === "image" && a.content.assetId === asset,
    );
  if (accessible && !failed)
    return (
      <img
        src={scopeCloudApiUrl("/api/assets/" + asset)}
        alt={alt}
        loading="lazy"
        onError={() => setFailed(true)}
      />
    );
  if (webURL(src))
    return (
      <Link href={src} state={state} catalog={catalog} onOpen={onOpen}>
        {t("conversation.markdown.viewExternalImage", { alt })}
      </Link>
    );
  if (id)
    return (
      <Button unstyled className="inline-object-link" onClick={() => onOpen(id!)}>
        {t("conversation.markdown.viewImageText", { alt })}
      </Button>
    );
  if (resourceScope) {
    const attachmentUri = attachmentLink(src);
    if (attachmentUri) {
      return (
        <SessionImage
          alt={alt}
          requestedPath={attachmentUri}
          isAttachment
          resourceScope={resourceScope}
          openRemoteFile={openRemoteFile}
          streaming={streaming}
        />
      );
    }
    const targetFile = targetFileLink(src);
    const localPath = localFileLink(src);
    const relativePath = relativeFileLink(src);
    const requestedPath = targetFile?.path ?? localPath ?? relativePath;
    if (requestedPath) {
      if (hasSafeInlineImageExt(requestedPath)) {
        return (
          <SessionImage
            alt={alt}
            requestedPath={requestedPath}
            targetId={targetFile?.targetId}
            resourceScope={resourceScope}
            openRemoteFile={openRemoteFile}
            streaming={streaming}
          />
        );
      }
      return (
        <Link
          href={src}
          state={state}
          catalog={catalog}
          onOpen={onOpen}
          resourceScope={resourceScope}
          openRemoteFile={openRemoteFile}
        >
          {t("conversation.markdown.viewImageText", { alt })}
        </Link>
      );
    }
  }
  return (
    <span className="muted">
      {t("conversation.markdown.imageUnavailable", { alt })}
    </span>
  );
}

/** Content cannot execute code or load remote media just by being rendered. */
export function SafeMarkdown({
  children,
  state,
  catalog,
  onOpen,
  documentTitle,
  streaming = false,
  copyable = true,
  resourceScope,
}: {
  children: string;
  state: Workspace;
  catalog?: readonly PlatformContent[];
  onOpen: (id: string, revision?: number) => void;
  documentTitle?: string;
  streaming?: boolean;
  copyable?: boolean;
  resourceScope?: MarkdownResourceScope;
}) {
  const [previewFile, setPreviewFile] = useState<
    SessionTargetFileResult | BrowserFilePreview | null
  >(null);
  const [loadingPath, setLoadingPath] = useState<string | null>(null);
  const [previewError, setPreviewError] = useState<{
    path: string;
    message: string;
    targetId?: string;
  } | null>(null);
  const [activeRequest, setActiveRequest] = useState<{
    path: string;
    targetId?: string;
    intent: FileLinkAction;
  } | null>(null);
  const [availableTargets, setAvailableTargets] =
    useState<readonly SessionExecutionTarget[]>(noPreviewTargets);
  const targetRequestRef = useRef<AbortController | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const identity = applicationIdentity();
  const previewScope = JSON.stringify([
    identity,
    resourceScope?.projectId,
    resourceScope?.conversationId,
    resourceScope?.threadId,
    resourceScope?.rootTurnId,
  ]);
  const previewOwner = useRef<string | null>(null);

  const cancelPreviewRequests = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    targetRequestRef.current?.abort();
    targetRequestRef.current = null;
  }, []);

  const closePreview = useCallback(() => {
    cancelPreviewRequests();
    setLoadingPath(null);
    setPreviewFile(null);
    setPreviewError(null);
    setActiveRequest(null);
    setAvailableTargets(noPreviewTargets);
  }, [cancelPreviewRequests]);

  useLayoutEffect(() => {
    previewOwner.current = previewScope;
    closePreview();
    return () => {
      previewOwner.current = null;
      cancelPreviewRequests();
    };
  }, [previewScope, closePreview, cancelPreviewRequests]);

  const openRemoteFile = useCallback<OpenLinkedFile>(
    async ({ path, targetId, intent = "open" }) => {
      if (!resourceScope) {
        throw new Error(t("conversation.markdown.missingSource"));
      }
      if (
        previewOwner.current !== previewScope ||
        applicationIdentity() !== identity
      )
        return;
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      setPreviewFile(null);
      setPreviewError(null);
      setActiveRequest({ path, intent, ...(targetId ? { targetId } : {}) });
      const browserTarget = browserNodeId.safeParse(targetId).data;
      // Native opens usually finish before a dialog can be useful. Keep
      // the link busy immediately and show progress only on slower reads.
      const native =
        !browserTarget && window.morphzDesktop?.application?.openSessionFile;
      const loadingTimer = native
        ? window.setTimeout(() => {
            if (!controller.signal.aborted) setLoadingPath(path);
          }, 200)
        : undefined;
      if (!native) setLoadingPath(path);
      if (
        !browserTarget &&
        !attachmentLink(path) &&
        intent === "open" &&
        !resourceScope.threadId &&
        !resourceScope.rootTurnId &&
        !targetRequestRef.current
      ) {
        const targetRequest = new AbortController();
        targetRequestRef.current = targetRequest;
        void applicationCall(
          "session-permissions.read",
          sessionPermissionsReadScope(resourceScope),
          { signal: targetRequest.signal },
        )
          .then((raw) => {
            if (
              targetRequest.signal.aborted ||
              applicationIdentity() !== identity
            )
              return;
            const parsed = sessionPermissionsSnapshotSchema.parse(raw);
            if (
              parsed.scope.projectId !== resourceScope.projectId ||
              parsed.scope.conversationId !== resourceScope.conversationId
            )
              throw new Error(t("conversation.markdown.nodeListMismatch"));
            setAvailableTargets(
              parsed.targets.filter((item) => item.status !== "disabled"),
            );
          })
          .catch(() => {
            if (targetRequestRef.current === targetRequest) {
              targetRequestRef.current = null;
            }
          });
      }
      try {
        if (browserTarget && !resourceScope.browserWorkspace)
          throw new Error(t("conversation.markdown.openFileOriginBrowser"));
        const result = browserTarget
          ? {
              action: "preview" as const,
              file: await browserFilePreview(
                {
                  ...resourceScope.browserWorkspace!,
                  projectId: resourceScope.projectId,
                  conversationId: resourceScope.conversationId,
                },
                { path, targetId: browserTarget },
              ),
            }
          : await openSessionFile(
              sessionLink(resourceScope, path, targetId),
              controller.signal,
              intent,
            );
        if (controller.signal.aborted || applicationIdentity() !== identity)
          return;
        if (result.action !== "preview") {
          closePreview();
          if (result.action === "revealed") return "revealed";
          return;
        }
        setLoadingPath(null);
        setPreviewFile(result.file);
      } catch (cause) {
        if (controller.signal.aborted || applicationIdentity() !== identity)
          return;
        setLoadingPath(null);
        setPreviewError({
          path,
          targetId,
          message: resourceLinkError(cause),
        });
      } finally {
        window.clearTimeout(loadingTimer);
        if (abortRef.current === controller) {
          abortRef.current = null;
        }
      }
    },
    [resourceScope, identity, previewScope, closePreview],
  );

  return (
    <MarkdownScope.Provider
      value={{
        state,
        catalog,
        onOpen,
        copyable,
        streaming,
        resourceScope,
        openRemoteFile,
      }}
    >
      <MarkdownBody documentTitle={documentTitle} streaming={streaming}>
        {children}
      </MarkdownBody>
      {previewFile || loadingPath || previewError ? (
        <RemoteFilePreviewModal
          file={previewFile}
          loading={loadingPath ? { path: loadingPath } : null}
          error={
            previewError
              ? { path: previewError.path, message: previewError.message }
              : null
          }
          targets={
            attachmentLink(activeRequest?.path ?? "") ||
            resourceScope?.threadId ||
            resourceScope?.rootTurnId ||
            activeRequest?.intent !== "open"
              ? []
              : availableTargets
          }
          selectedTargetId={previewFile?.targetId ?? activeRequest?.targetId}
          onSelectTarget={(nextTargetId) => {
            if (
              resourceScope?.threadId ||
              resourceScope?.rootTurnId ||
              activeRequest?.intent !== "open"
            )
              return;
            const retryPath =
              activeRequest?.path ??
              previewError?.path ??
              previewFile?.resolvedPath;
            if (!retryPath) return;
            void openRemoteFile({ path: retryPath, targetId: nextTargetId });
          }}
          onClose={closePreview}
          onRetry={
            previewError
              ? () =>
                  void openRemoteFile({
                    path: previewError.path,
                    targetId: previewError.targetId,
                    intent: activeRequest?.intent,
                  })
              : undefined
          }
        />
      ) : null}
    </MarkdownScope.Provider>
  );
}

// Only changed prose needs parsing. Scope stays outside the memo boundary so
// existing links/media still receive fresh permissions, versions and actions.
const MarkdownBody = memo(function MarkdownBody({
  children,
  documentTitle,
  streaming,
}: {
  children: string;
  documentTitle?: string;
  streaming: boolean;
}) {
  const source = normalizeMathDelimiters(children);
  const mathRehypePlugins = useMarkdownMathPlugins(source);
  const previous = useRef<StreamTextState>({
    source,
    active: streaming,
    ranges: [],
  });
  const next = advanceStreamText(
    previous.current,
    source,
    streaming,
    Date.now(),
  );
  useLayoutEffect(() => {
    previous.current = next;
  });
  return (
    <Markdown
      skipHtml
      remarkPlugins={[
        ...markdownRemarkPlugins,
        contentReferenceLinks,
        [omitRepeatedDocumentTitle, { title: documentTitle }],
      ]}
      rehypePlugins={[
        [streamingTextPlugin, { source, ranges: next.ranges }],
        preserveMarkdownLineBreaks,
        ...mathRehypePlugins,
      ]}
      urlTransform={(url, key) =>
        webURL(url) ||
        (key === "href" && parseResourceAddress(url)) ||
        objectLink(url) ||
        /^\/api\/assets\/[a-zA-Z0-9_-]+$/.test(url) ||
        ((key === "href" || key === "src") &&
          (attachmentLink(url) ||
            targetFileLink(url) ||
            localFileLink(url) ||
            relativeFileLink(url)))
          ? url
          : ""
      }
      components={markdownComponents}
    >
      {source}
    </Markdown>
  );
});
