import type {
  SessionTargetFileReadRequest,
  SessionTargetFileDownload,
  SessionTargetFileResult,
} from "../../../packages/core/src/session-target-files.js";
import {
  terminalChangeSchema,
  terminalChangeScopeSchema,
  type TerminalChange,
} from "../../../packages/core/src/terminal.js";
import {
  cognitiveAppApplicationRoute,
  type ApplicationInvocation,
  type ApplicationMethod,
  type ApplicationReply,
} from "../../../packages/core/src/application-api.js";
import { parseCognitiveAppRequest } from "../../../packages/core/src/cognitive-app-api.js";
import {
  parseCognitiveAppViewRequest,
  parseCognitiveAppViewResponse,
} from "../../../packages/core/src/cognitive-app-view-api.js";
import {
  cognitiveAppViewApplicationRoute,
  type CognitiveAppViewApplicationMethod,
  type CognitiveAppViewApplicationRequest,
  type CognitiveAppViewApplicationResponse,
} from "../../../packages/core/src/cognitive-app-view-methods.js";
import {
  HttpApplicationClient,
  ApplicationRequestError,
  type CallOptions,
} from "../../../packages/core/src/http-application-client.js";
import { startupScopeKey } from "./startup-preload-hint.js";
import { t } from "./i18n/index.js";
import {
  conversationFrameSchema,
  conversationStreamSchema,
  type ConversationStream,
  type LiveMessage,
} from "../../../packages/core/src/live-conversation.js";
import type { FileLinkAction, FileLinkRequest } from "./desktop.js";
import {
  discussionReplyNoticesSchema,
  type DiscussionReplyNotices,
} from "../../../packages/core/src/comment-discussions.js";
import {
  workspaceChangeWithDomainsSchema,
  channelEventsScopeSchema,
  monitorEventsScopeSchema,
  type ChannelEventsScope,
  type MonitorEventsScope,
  type WorkspaceChange,
} from "../../../packages/core/src/workspace-changes.js";
import {
  channelLiveEventSchema,
  type ChannelLiveEvent,
} from "../../../packages/core/src/channels.js";
import {
  monitorLiveEventSchema,
  type MonitorLiveEvent,
} from "../../../packages/core/src/monitor.js";
import {
  runtimeStatusFrameSchema,
  type RuntimeStatusFrame,
} from "../../../packages/core/src/runtime-status-stream.js";
import {
  scopeCloudApiUrl,
  scopeCloudFetch,
} from "./cloud-workspace-agent.js";

export { ApplicationRequestError as RequestError };
const http = new HttpApplicationClient("", scopeCloudFetch);
let identity = "disconnected",
  generation = "",
  connectionEpoch = 0,
  identityTransition = false;
export const applicationIdentity = () => identity;
function clearStartupPreload(abort = true) {
  if (typeof window === "undefined") return undefined;
  const preload = window.__morphzStartupPreload;
  if (!preload) return undefined;
  delete window.__morphzStartupPreload;
  if (abort) preload.controller.abort();
  return preload;
}
function observeIdentity(value: unknown) {
  if (
    value &&
    typeof value === "object" &&
    "csrfToken" in value &&
    "centerId" in value &&
    "principalId" in value
  ) {
    generation = String(value.csrfToken);
    identity = `${String(value.centerId)}:${String(value.principalId)}:${generation}`;
  }
}

/** No URL is sent across the desktop bridge: only allowlisted logical operations. */
export function applicationCall(
  method: ApplicationMethod,
  params?: unknown,
  options: CallOptions = {},
): Promise<unknown> {
  return transportCall(method, params, options);
}

type SessionFileOpenResult =
  | { action: "opened" | "revealed" | "saved" | "cancelled" }
  | { action: "preview"; file: SessionTargetFileResult };

export async function fileLinkMenu(link: FileLinkRequest) {
  if (identityTransition) return null;
  const epoch = connectionEpoch;
  const choice = await window.morphzDesktop?.fileLinkMenu?.(link, generation);
  return epoch === connectionEpoch ? choice : null;
}

export async function openSessionFile(
  request: SessionTargetFileReadRequest,
  signal: AbortSignal,
  intent: FileLinkAction = "open",
): Promise<SessionFileOpenResult> {
  const native =
    typeof window !== "undefined" &&
    window.morphzDesktop?.application?.openSessionFile;
  if (native)
    return (await transportCall(
      "session-files.read",
      request,
      { signal },
      (invocation) => native(invocation, intent),
    )) as SessionFileOpenResult;
  if (intent !== "open")
    throw new Error(t("common_a.transport.desktopRequired"));
  const file = (await applicationCall(
    "session-files.read",
    { ...request, delivery: "browser" },
    {
      signal,
    },
  )) as SessionTargetFileResult | SessionTargetFileDownload;
  if ("kind" in file) {
    if (file.kind !== "download" || !/^[a-f0-9]{64}$/.test(file.ticket))
      throw new Error(t("common_a.transport.invalidDownloadTicket"));
    signal.throwIfAborted();
    const anchor = document.createElement("a");
    anchor.href = scopeCloudApiUrl("/api/session-files/download/" + file.ticket);
    anchor.download = "";
    anchor.rel = "noreferrer";
    document.body.appendChild(anchor);
    try {
      anchor.click();
    } finally {
      anchor.remove();
    }
    return { action: "saved" };
  }
  return { action: "preview", file };
}

async function transportCall(
  method: ApplicationMethod,
  params: unknown,
  options: CallOptions,
  openFile?: (request: ApplicationInvocation) => Promise<ApplicationReply>,
): Promise<unknown> {
  const cognitive = cognitiveAppApplicationRoute(method);
  const view = cognitiveAppViewApplicationRoute(method);
  const guarded = cognitive || view;
  let commandId: string | undefined;
  if (cognitive) {
    try {
      params = parseCognitiveAppRequest(cognitive.method, params);
    } catch {
      throw new ApplicationRequestError(
        400,
        t("common_a.transport.invalidRequest"),
        "invalid",
      );
    }
    if (
      params &&
      typeof params === "object" &&
      "commandId" in params &&
      typeof params.commandId === "string"
    )
      commandId = params.commandId;
  }
  if (view) {
    try {
      params = parseCognitiveAppViewRequest(view.method, params);
    } catch {
      throw new ApplicationRequestError(
        400,
        t("common_a.transport.invalidRequest"),
        "invalid",
      );
    }
    if (
      params &&
      typeof params === "object" &&
      "commandId" in params &&
      typeof params.commandId === "string"
    )
      commandId = params.commandId;
  }
  const cancelled = () =>
    new ApplicationRequestError(
      408,
      t("common_a.transport.requestCancelledNoRollback"),
      "cancelled",
      commandId,
    );
  const assertNotAborted = () => {
    if (guarded && options.signal?.aborted) throw cancelled();
    options.signal?.throwIfAborted();
  };
  assertNotAborted();
  if (identityTransition)
    throw new ApplicationRequestError(
      409,
      t("common_a.transport.identitySwitching"),
      guarded ? "conflict" : undefined,
      commandId,
    );
  const changesIdentity = method === "login" || method === "logout";
  if (changesIdentity) {
    clearStartupPreload(true);
    identityTransition = true;
    connectionEpoch++;
  }
  const epoch = connectionEpoch;
  try {
    const bridge =
      typeof window === "undefined"
        ? undefined
        : window.morphzDesktop?.application;
    const requestOptions = {
      ...options,
      identityGeneration: options.identityGeneration ?? generation,
    };
    assertNotAborted();
    let value: unknown;
    if (!bridge) {
      const preload =
        method === "platform.bootstrap"
          ? clearStartupPreload(false)
          : undefined;
      const bootstrapParams =
        method === "platform.bootstrap" && params && typeof params === "object"
          ? (params as {
              includeStartup?: unknown;
              projectId?: unknown;
              conversationId?: unknown;
            })
          : undefined;
      const expectedScopeKey =
        bootstrapParams &&
        typeof bootstrapParams.projectId === "string" &&
        bootstrapParams.projectId &&
        typeof bootstrapParams.conversationId === "string" &&
        bootstrapParams.conversationId
          ? startupScopeKey({
              projectId: bootstrapParams.projectId,
              conversationId: bootstrapParams.conversationId,
            })
          : "";
      if (
        preload &&
        epoch === 0 &&
        bootstrapParams?.includeStartup === true &&
        preload.scopeKey === expectedScopeKey
      ) {
        const abortPreload = () => preload.controller.abort();
        options.signal?.addEventListener("abort", abortPreload, { once: true });
        let result;
        try {
          result = await preload.promise;
        } finally {
          options.signal?.removeEventListener("abort", abortPreload);
        }
        assertNotAborted();
        if (result.ok) {
          value = result.value;
        } else if (!result.networkError) {
          throw new ApplicationRequestError(
            result.status,
            result.message,
            result.code,
          );
        } else {
          value = await http.call(method, params, requestOptions);
        }
      } else {
        if (preload) preload.controller.abort();
        value = await http.call(method, params, requestOptions);
      }
    } else {
      const id = crypto.randomUUID();
      const reply = await new Promise<ApplicationReply>((resolve, reject) => {
        const abort = () => {
          if (guarded) {
            try {
              bridge.cancel(id);
            } catch {
              // A disconnected IPC channel cannot confirm cancellation. Keep
              // the original command for receipt recovery, never a resend.
            }
            reject(cancelled());
            return;
          }
          bridge.cancel(id);
          reject(
            options.signal?.reason ??
              new DOMException(
                t("common_a.transport.requestCancelled"),
                "AbortError",
              ),
          );
        };
        options.signal?.addEventListener("abort", abort, { once: true });
        const request = {
          id,
          method,
          params,
          ...(method !== "platform.bootstrap" && method !== "login"
            ? { identityGeneration: requestOptions.identityGeneration }
            : {}),
        };
        const pending = openFile ? openFile(request) : bridge.invoke(request);
        pending
          .then(resolve, reject)
          .finally(() => options.signal?.removeEventListener("abort", abort));
      });
      assertNotAborted();
      if (!reply.ok)
        throw new ApplicationRequestError(
          reply.error.status,
          reply.error.message,
          reply.error.code,
          commandId,
          reply.error.details,
        );
      value = reply.value;
    }
    assertNotAborted();
    if (epoch !== connectionEpoch) {
      if (guarded)
        throw new ApplicationRequestError(
          408,
          t("common_a.transport.identitySwitchedDiscarded"),
          "cancelled",
          commandId,
        );
      throw new DOMException(
        t("common_a.transport.identitySwitchedDiscarded"),
        "AbortError",
      );
    }
    if (method === "platform.bootstrap") observeIdentity(value);
    if (method === "login" || method === "logout") {
      identity = "disconnected";
      generation = "";
    }
    if (view) {
      try {
        return parseCognitiveAppViewResponse(view.method, value);
      } catch {
        throw new ApplicationRequestError(
          503,
          t("common_a.transport.windowContractMismatch"),
          "contract",
          commandId,
        );
      }
    }
    return value;
  } catch (error) {
    if (!guarded) throw error;
    if (options.signal?.aborted) throw cancelled();
    if (error instanceof ApplicationRequestError)
      throw new ApplicationRequestError(
        error.status,
        error.message,
        error.code,
        commandId,
      );
    throw new ApplicationRequestError(
      503,
      t("common_a.transport.appUnavailable"),
      "unavailable",
      commandId,
    );
  } finally {
    if (changesIdentity) {
      identityTransition = false;
      connectionEpoch++;
    }
  }
}

/** Typed presentation client; the mature general function's contextual type
 * remains unchanged for existing consumers and interaction-owner ports. */
export function cognitiveAppViewCall<
  M extends CognitiveAppViewApplicationMethod,
>(
  method: M,
  params: CognitiveAppViewApplicationRequest<M>,
  options?: CallOptions,
): Promise<CognitiveAppViewApplicationResponse<M>> {
  return applicationCall(method, params, options) as Promise<
    CognitiveAppViewApplicationResponse<M>
  >;
}

/** The formal exchange and execution inspector share the Platform Session stream. */
export function subscribeConversation(
  scope: { projectId: string; conversationId: string; discussionId?: string },
  update: (value: ConversationStream) => void,
) {
  const bridge = window.morphzDesktop?.application;
  let current: ConversationStream = { connected: false, messages: [] },
    closed = false;
  const disconnectedPrefixes = new Map<string, LiveMessage>();
  const lost = () => {
    current = {
      ...current,
      connected: false,
      messages: current.messages.map((m) =>
        m.streaming === undefined ? m : { ...m, streaming: false },
      ),
    };
    for (const message of current.messages)
      if (
        message.kind !== "tool" &&
        message.streaming !== undefined &&
        message.text
      )
        disconnectedPrefixes.set(message.id, message);
    if (!closed) update(current);
  };
  const receive = (
    value: ConversationStream,
    removed: string[] = [],
    reset = false,
  ) => {
    for (const id of removed) disconnectedPrefixes.delete(id);
    for (const message of value.messages)
      for (const [id, prefix] of disconnectedPrefixes)
        if (
          id === message.id ||
          (prefix.publicationKey &&
            prefix.publicationKey === message.publicationKey)
        )
          disconnectedPrefixes.delete(id);
    current = {
      connected: value.connected,
      messages: [...disconnectedPrefixes.values(), ...value.messages],
      ...(value.discussionActivity
        ? { discussionActivity: value.discussionActivity }
        : {}),
      ...(value.contextUsages
        ? { contextUsages: value.contextUsages }
        : !reset && current.contextUsages
          ? { contextUsages: current.contextUsages }
          : {}),
    };
    update(current);
  };
  if (bridge) {
    const id = crypto.randomUUID(),
      expected = generation;
    let retry: ReturnType<typeof setTimeout> | undefined,
      delay = 1000;
    const reconnect = () => {
      lost();
      if (closed || retry) return;
      retry = setTimeout(() => {
        retry = undefined;
        if (!closed)
          void bridge
            .subscribe(id, { ...scope, kind: "platform" }, expected)
            .catch(reconnect);
      }, delay);
      delay = Math.min(8000, delay * 2);
    };
    const dispose = bridge.onStream((event) => {
      if (event.id !== id || closed) return;
      if (event.closed) reconnect();
      else if (event.value) {
        try {
          const value = conversationStreamSchema.parse(event.value);
          delay = 1000;
          receive(value);
        } catch {
          reconnect();
        }
      }
    });
    void bridge
      .subscribe(id, { ...scope, kind: "platform" }, expected)
      .catch(reconnect);
    return () => {
      closed = true;
      clearTimeout(retry);
      bridge.unsubscribe(id);
      dispose();
    };
  }
  return createWebEventSource({
    url: `/api/platform/projects/${encodeURIComponent(scope.projectId)}/conversations/${encodeURIComponent(scope.conversationId)}/stream${scope.discussionId ? `?discussionId=${encodeURIComponent(scope.discussionId)}` : ""}`,
    onMessage: (event) => {
      if (closed) return true;
      try {
        const value = conversationFrameSchema.parse(JSON.parse(event.data));
        const messages = new Map(
          (value.reset ? [] : current.messages).map((m) => [m.id, m]),
        );
        for (const id of value.removed) messages.delete(id);
        for (const message of value.messages) messages.set(message.id, message);
        receive(
          {
            connected: value.connected,
            messages: [...messages.values()],
            ...(value.discussionActivity
              ? { discussionActivity: value.discussionActivity }
              : {}),
            ...(value.contextUsages
              ? { contextUsages: value.contextUsages }
              : !value.reset && current.contextUsages
                ? { contextUsages: current.contextUsages }
                : {}),
          },
          value.removed,
          value.reset,
        );
        return true;
      } catch {
        lost();
        return false;
      }
    },
    onError: lost,
    onDispose: () => {
      closed = true;
    },
  });
}

function createWebEventSource({
  url,
  onOpen,
  onMessage,
  onError,
  onDispose,
  maxClosedRetries = 6,
}: {
  url: string;
  onOpen?: () => void;
  onMessage: (event: MessageEvent<string>) => boolean | void;
  onError: () => void;
  onDispose?: () => void;
  maxClosedRetries?: number;
}): () => void {
  let closed = false;
  let connected = false;
  let closedFailures = 0;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let stream: EventSource | null = null;

  const scheduleReconnect = () => {
    if (closed || retryTimer || closedFailures >= maxClosedRetries) return;
    const baseMs = Math.min(30_000, 1000 * 2 ** closedFailures);
    const jitterMs = Math.floor(Math.random() * 500);
    closedFailures += 1;
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      if (!closed) connect();
    }, baseMs + jitterMs);
  };

  const connect = () => {
    if (closed) return;
    clearTimeout(retryTimer);
    retryTimer = undefined;
    stream?.close();
    const next = new EventSource(scopeCloudApiUrl(url));
    stream = next;
    next.onopen = () => {
      if (closed || stream !== next) return;
      onOpen?.();
    };
    next.onmessage = (event) => {
      if (closed || stream !== next) return;
      const accepted = onMessage(event as MessageEvent<string>);
      if (accepted !== false) {
        connected = true;
        closedFailures = 0;
      }
    };
    next.onerror = () => {
      if (closed || stream !== next) return;
      connected = false;
      onError();
      const closedState =
        typeof EventSource !== "undefined" && typeof EventSource.CLOSED === "number"
          ? EventSource.CLOSED
          : 2;
      if (next.readyState === closedState) {
        next.close();
        if (stream === next) stream = null;
        scheduleReconnect();
      }
    };
  };

  const wake = () => {
    if (closed || connected) return;
    if (
      typeof document !== "undefined" &&
      document.visibilityState === "hidden"
    ) {
      return;
    }
    const closedState =
      typeof EventSource !== "undefined" && typeof EventSource.CLOSED === "number"
        ? EventSource.CLOSED
        : 2;
    if (!stream || stream.readyState === closedState) {
      closedFailures = 0;
      connect();
    }
  };

  const canListenWindow =
    typeof window !== "undefined" && typeof window.addEventListener === "function";
  const canListenDocument =
    typeof document !== "undefined" &&
    typeof document.addEventListener === "function";
  if (canListenWindow) {
    window.addEventListener("online", wake);
  }
  if (canListenDocument) {
    document.addEventListener("visibilitychange", wake);
  }
  connect();

  return () => {
    closed = true;
    clearTimeout(retryTimer);
    stream?.close();
    stream = null;
    if (
      canListenWindow &&
      typeof window.removeEventListener === "function"
    ) {
      window.removeEventListener("online", wake);
    }
    if (
      canListenDocument &&
      typeof document.removeEventListener === "function"
    ) {
      document.removeEventListener("visibilitychange", wake);
    }
    onDispose?.();
  };
}

/** Invalidations carry no objects or authority. A new connection's first valid
 * frame requests a fresh authorized snapshot; its sequence is connection-local. */
function subscribeChangeHints<T extends { sequence: number }>(
  scope: Parameters<
    NonNullable<
      NonNullable<Window["morphzDesktop"]>["application"]
    >["subscribe"]
  >[1],
  url: string | null,
  parse: (raw: unknown) => T,
  update: (value: T) => void,
  lifecycle: { onConnected?: () => void; onClosed?: () => void },
) {
  const bridge = window.morphzDesktop?.application;
  const expected = generation,
    epoch = connectionEpoch;
  let closed = false,
    connected = false,
    sequence = 0;
  const validIdentity = () =>
    !closed &&
    !identityTransition &&
    epoch === connectionEpoch &&
    expected === generation;
  const lost = () => {
    connected = false;
    if (validIdentity()) lifecycle.onClosed?.();
  };
  const receive = (raw: unknown) => {
    if (!validIdentity()) return;
    const value = parse(raw);
    if (value.sequence <= sequence) return;
    sequence = value.sequence;
    if (!connected) {
      connected = true;
      lifecycle.onConnected?.();
    }
    update(value);
  };
  if (bridge) {
    let activeId = "",
      retry: ReturnType<typeof setTimeout> | undefined,
      delay = 1000;
    const reconnect = () => {
      lost();
      if (!validIdentity() || retry) return;
      retry = setTimeout(() => {
        retry = undefined;
        if (validIdentity()) subscribe();
      }, delay);
      delay = Math.min(8000, delay * 2);
    };
    const subscribe = () => {
      if (activeId) bridge.unsubscribe(activeId);
      activeId = crypto.randomUUID();
      sequence = 0;
      const id = activeId;
      void bridge.subscribe(id, scope, expected).catch(() => {
        if (id === activeId) reconnect();
      });
    };
    const dispose = bridge.onStream((event) => {
      if (event.id !== activeId || !validIdentity()) return;
      if (event.closed) reconnect();
      else if (event.value) {
        try {
          receive(event.value);
          delay = 1000;
        } catch {
          reconnect();
        }
      }
    });
    subscribe();
    return () => {
      closed = true;
      clearTimeout(retry);
      bridge.unsubscribe(activeId);
      dispose();
    };
  }
  if (url === null) return () => {};
  return createWebEventSource({
    url,
    onOpen: () => {
      sequence = 0;
      connected = false;
    },
    onMessage: (event) => {
      try {
        receive(JSON.parse(event.data));
        return true;
      } catch {
        lost();
        return false;
      }
    },
    onError: lost,
    onDispose: () => {
      closed = true;
    },
  });
}

const workspaceDomainListeners = new Set<(value: WorkspaceChange) => void>();
const GLOBAL_WORKSPACE_DOMAINS = new Set([
  "platform",
  "objects",
  "script-studio",
  "runtime",
]);

export function subscribeWorkspaceDomainChanges(
  listener: (value: WorkspaceChange) => void,
): () => void {
  workspaceDomainListeners.add(listener);
  return () => {
    workspaceDomainListeners.delete(listener);
  };
}

export function subscribeWorkspaceChanges(
  update: (value: WorkspaceChange) => void,
  lifecycle: { onConnected?: () => void; onClosed?: () => void } = {},
) {
  return subscribeChangeHints(
    { kind: "workspace", includeDomains: true },
    "/api/platform/workspace/stream?domains=1",
    (raw) => workspaceChangeWithDomainsSchema.parse(raw),
    (value) => {
      for (const listener of workspaceDomainListeners) {
        try {
          listener(value);
        } catch {
          // Listener isolation: never break primary transport stream.
        }
      }
      const isGlobal =
        value.accessChanged ||
        value.reason === "resync" ||
        !value.domains?.length ||
        value.domains.some((domain) => GLOBAL_WORKSPACE_DOMAINS.has(domain));
      if (isGlobal) update(value);
    },
    lifecycle,
  );
}
export function subscribeRuntimeStatus(
  update: (value: RuntimeStatusFrame) => void,
  lifecycle: { onConnected?: () => void; onClosed?: () => void } = {},
) {
  return subscribeChangeHints(
    { kind: "runtime-status" },
    "/api/platform/runtime/stream",
    (raw) => runtimeStatusFrameSchema.parse(raw),
    update,
    lifecycle,
  );
}
export function subscribeDiscussionReplies(
  scope: { projectId: string; conversationId: string },
  update: (value: DiscussionReplyNotices) => void,
) {
  return subscribeChangeHints(
    { ...scope, kind: "discussion-replies" },
    null,
    (raw) => discussionReplyNoticesSchema.parse(raw),
    update,
    {},
  );
}
export function subscribeTerminalChanges(
  scope: import("zod").infer<typeof terminalChangeScopeSchema>,
  update: (value: TerminalChange) => void,
  lifecycle: { onConnected?: () => void; onClosed?: () => void } = {},
) {
  const owned = terminalChangeScopeSchema.parse(scope);
  return subscribeChangeHints(
    owned,
    `/api/platform/terminal/stream?scope=${encodeURIComponent(JSON.stringify(owned))}`,
    (raw) => terminalChangeSchema.parse(raw),
    update,
    lifecycle,
  );
}

export function subscribeChannelEvents(
  scope: ChannelEventsScope,
  update: (event: ChannelLiveEvent) => void,
  lifecycle: { onOpen?: () => void; onError?: () => void } = {},
): () => void {
  const owned = channelEventsScopeSchema.parse(scope);
  const bridge = window.morphzDesktop?.application;
  let closed = false;
  if (bridge) {
    const id = crypto.randomUUID(),
      expected = generation;
    let retry: ReturnType<typeof setTimeout> | undefined,
      delay = 1000;
    const lost = () => {
      if (!closed) lifecycle.onError?.();
    };
    const reconnect = () => {
      lost();
      if (closed || retry) return;
      retry = setTimeout(() => {
        retry = undefined;
        if (!closed)
          void bridge
            .subscribe(id, owned, expected)
            .catch(reconnect);
      }, delay);
      delay = Math.min(30_000, delay * 2);
    };
    const dispose = bridge.onStream((event) => {
      if (event.id !== id || closed) return;
      if (event.closed) reconnect();
      else if (event.value) {
        const parsed = channelLiveEventSchema.safeParse(event.value);
        if (!parsed.success) {
          reconnect();
          return;
        }
        delay = 1000;
        if (parsed.data.type === "connected") {
          lifecycle.onOpen?.();
        }
        update(parsed.data);
      }
    });
    void bridge
      .subscribe(id, owned, expected)
      .then(() => {
        if (!closed) lifecycle.onOpen?.();
      })
      .catch(reconnect);
    return () => {
      closed = true;
      clearTimeout(retry);
      bridge.unsubscribe(id);
      dispose();
    };
  }
  const url = `/api/platform/channels/stream${owned.loginId ? `?loginId=${encodeURIComponent(owned.loginId)}` : ""}`;
  return createWebEventSource({
    url,
    onOpen: () => {
      if (!closed) lifecycle.onOpen?.();
    },
    onMessage: (event) => {
      if (closed) return true;
      try {
        const parsed = channelLiveEventSchema.safeParse(JSON.parse(event.data));
        if (!parsed.success) {
          lifecycle.onError?.();
          return false;
        }
        update(parsed.data);
        return true;
      } catch {
        lifecycle.onError?.();
        return false;
      }
    },
    onError: () => {
      if (!closed) lifecycle.onError?.();
    },
    onDispose: () => {
      closed = true;
    },
  });
}

export function subscribeMonitorEvents(
  scope: MonitorEventsScope,
  update: (event: MonitorLiveEvent) => void,
  lifecycle: { onOpen?: () => void; onError?: () => void } = {},
): () => void {
  const owned = monitorEventsScopeSchema.parse(scope);
  const bridge = window.morphzDesktop?.application;
  let closed = false;
  if (bridge) {
    const id = crypto.randomUUID(),
      expected = generation;
    let retry: ReturnType<typeof setTimeout> | undefined,
      delay = 1000;
    const lost = () => {
      if (!closed) lifecycle.onError?.();
    };
    const reconnect = () => {
      lost();
      if (closed || retry) return;
      retry = setTimeout(() => {
        retry = undefined;
        if (!closed)
          void bridge
            .subscribe(id, owned, expected)
            .catch(reconnect);
      }, delay);
      delay = Math.min(30_000, delay * 2);
    };
    const dispose = bridge.onStream((event) => {
      if (event.id !== id || closed) return;
      if (event.closed) reconnect();
      else if (event.value) {
        const parsed = monitorLiveEventSchema.safeParse(event.value);
        if (!parsed.success) {
          reconnect();
          return;
        }
        delay = 1000;
        if (parsed.data.type === "connected") {
          lifecycle.onOpen?.();
        }
        update(parsed.data);
      }
    });
    void bridge
      .subscribe(id, owned, expected)
      .then(() => {
        if (!closed) lifecycle.onOpen?.();
      })
      .catch(reconnect);
    return () => {
      closed = true;
      clearTimeout(retry);
      bridge.unsubscribe(id);
      dispose();
    };
  }
  const url = `/api/platform/monitor/stream${owned.projectId ? `?projectId=${encodeURIComponent(owned.projectId)}` : ""}`;
  return createWebEventSource({
    url,
    onOpen: () => {
      if (!closed) lifecycle.onOpen?.();
    },
    onMessage: (event) => {
      if (closed) return true;
      try {
        const parsed = monitorLiveEventSchema.safeParse(JSON.parse(event.data));
        if (!parsed.success) {
          lifecycle.onError?.();
          return false;
        }
        if (parsed.data.type === "connected") {
          lifecycle.onOpen?.();
        }
        update(parsed.data);
        return true;
      } catch {
        lifecycle.onError?.();
        return false;
      }
    },
    onError: () => {
      if (!closed) lifecycle.onError?.();
    },
    onDispose: () => {
      closed = true;
    },
  });
}
