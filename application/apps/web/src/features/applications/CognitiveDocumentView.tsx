import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import {
  Activity,
  Bookmark,
  BookOpen,
  Code2,
  Globe,
  Layers,
  List,
  MessageSquareText,
  MoreHorizontal,
  Play,
  Plus,
  RefreshCw,
  RotateCw,
  Search,
  SlidersHorizontal,
  Terminal,
  X,
} from "lucide-react";
import type {
  AppInvalidationMessage,
  DeclarativeInspectorPanel,
  DeclarativeToolbarAction,
} from "../../../../../packages/cognitive-app-sdk/src/browser-wire.js";
import type { CognitiveSurfaceContext } from "../../../../../packages/core/src/cognitive-app-surface-context.js";
import type { CognitiveAppViewUi } from "../../../../../packages/core/src/cognitive-app-view-api.js";
import type { CognitiveBrowserRouterPorts } from "../../host/cognitive-browser-router.js";
import {
  createCognitiveDocumentConsumer,
  type CognitiveDocumentPresentation,
} from "../../host/cognitive-document-consumer.js";
import { Button, PopoverSurface } from "../../components/ui/index.js";
import { t, useLocale } from "../../i18n/index.js";
import { subscribeChannelEvents } from "../../application-transport.js";

function isTerminalChannelLoginStatus(status: unknown): boolean {
  return (
    status === "confirmed" ||
    status === "expired" ||
    status === "cancelled" ||
    status === "failed" ||
    status === "error"
  );
}

export interface CognitiveDocumentViewProps {
  source: CognitiveAppViewUi | null;
  /** Real identity/read-owner incarnation, not conversation, theme or save CAS. */
  mountKey: string | number;
  status:
    "idle" | "loading" | "absent" | "closed" | "unbound" | "error" | "ready";
  message: string;
  current(): boolean;
  routerPorts: CognitiveBrowserRouterPorts;
  presentation: CognitiveDocumentPresentation;
  toolbarTarget?: HTMLElement | null;
  invalidationEvent?: AppInvalidationMessage | null;
  invalidationRevision?: number;
  conversationInvalidationRevision?: number;
  onSurfaceContextChange?(context: CognitiveSurfaceContext | null): void;
  onInspectorPanelChange?(panel: DeclarativeInspectorPanel | null): void;
  inspectorActionRef?: {
    current: ((actionId: string, itemId?: string) => void) | null;
  };
  onRetry(): void;
  onClose(): void;
}

type ToolbarIconName = NonNullable<DeclarativeToolbarAction["icon"]>;
const TOOLBAR_ICONS: Record<
  ToolbarIconName,
  ComponentType<{ className?: string; "aria-hidden"?: boolean }>
> = {
  activity: Activity,
  annotations: MessageSquareText,
  outline: List,
  book: BookOpen,
  layers: Layers,
  code: Code2,
  play: Play,
  refresh: RefreshCw,
  plus: Plus,
  terminal: Terminal,
  globe: Globe,
  search: Search,
  bookmark: Bookmark,
  sliders: SlidersHorizontal,
};

type Consumer = ReturnType<typeof createCognitiveDocumentConsumer>;
type Plan = {
  source: CognitiveAppViewUi | null;
  current(): boolean;
  routerPorts: CognitiveBrowserRouterPorts;
  ready: boolean;
};
type Mount = {
  plan: Plan;
  controller: AbortController;
  live: boolean;
  consumer?: Consumer;
  disposeChannelLoginStream?: () => void;
};

/** React lifetime/presentation leaf only. The parent supplies an authenticated
 * immutable read and a captured real-owner lease; neither props nor ready are
 * authority. This component never launches, binds, grants, closes or sends. */
export function CognitiveDocumentView(props: CognitiveDocumentViewProps) {
  useLocale();
  const container = useRef<HTMLDivElement>(null);
  const mounted = useRef<Mount | null>(null);
  const menuTriggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [failedPlan, setFailedPlan] = useState<Plan | null>(null);
  const [readyPlan, setReadyPlan] = useState<Plan | null>(null);
  const [toolbarActions, setToolbarActions] = useState<
    readonly DeclarativeToolbarAction[]
  >([]);
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuCoords, setMenuCoords] = useState<{ top: number; right: number }>({
    top: 44,
    right: 12,
  });
  const executable = props.status === "ready" && props.source !== null;
  // Capture callbacks for this exact immutable source/owner. A subsequent
  // callback cannot lend a new owner's authority to the old Document.
  const plan = useMemo<Plan>(
    () => ({
      source: props.source,
      current: props.current,
      routerPorts: props.routerPorts,
      ready: executable,
    }),
    [props.source, props.mountKey, executable],
  );

  function current(mount: Mount) {
    if (!mount.live || mounted.current !== mount) return false;
    try {
      return (
        mount.plan.current() &&
        mount.live &&
        mounted.current === mount &&
        !mount.controller.signal.aborted
      );
    } catch {
      return false;
    }
  }
  function stop(mount: Mount) {
    if (!mount.live) return;
    mount.live = false;
    mount.disposeChannelLoginStream?.();
    mount.disposeChannelLoginStream = undefined;
    mount.controller.abort();
    mount.consumer?.retire();
  }
  function failed(mount: Mount) {
    if (!mount.live || mounted.current !== mount) return;
    stop(mount);
    setFailedPlan(mount.plan);
  }

  useLayoutEffect(() => {
    if (!plan.ready) return;
    const mount: Mount = {
      plan,
      controller: new AbortController(),
      live: true,
    };
    mounted.current = mount;
    return () => {
      // Synchronous retirement precedes the passive cleanup and late promises.
      // Cleanup is not an explicit Human close of the persisted view.
      stop(mount);
      if (mounted.current === mount) mounted.current = null;
      if (props.inspectorActionRef) props.inspectorActionRef.current = null;
      props.onSurfaceContextChange?.(null);
      props.onInspectorPanelChange?.(null);
    };
  }, [plan]);

  useLayoutEffect(() => {
    const mount = mounted.current;
    // Initial child layout precedes the parent's published-owner layout. Check
    // only an already-created consumer here; creation waits for passive effect.
    if (mount?.consumer && !current(mount)) failed(mount);
  });

  useEffect(() => {
    const mount = mounted.current;
    if (
      !mount?.live ||
      mount.plan !== plan ||
      !plan.source ||
      !container.current
    )
      return;
    try {
      const consumer = createCognitiveDocumentConsumer({
        source: plan.source,
        container: container.current,
        routerPorts: {
          ...plan.routerPorts,
          call: async (method, parameters, callOptions) => {
            const res = await plan.routerPorts.call(
              method,
              parameters,
              callOptions,
            );
            if (method === "sharing.channels.wechat.cancel") {
              mount.disposeChannelLoginStream?.();
              mount.disposeChannelLoginStream = undefined;
            } else if (
              method === "sharing.channels.wechat.start" &&
              res &&
              typeof res === "object"
            ) {
              const snap = res as { loginId?: unknown; status?: unknown };
              mount.disposeChannelLoginStream?.();
              mount.disposeChannelLoginStream = undefined;
              if (
                typeof snap.loginId === "string" &&
                snap.loginId.length > 0 &&
                !isTerminalChannelLoginStatus(snap.status) &&
                current(mount)
              ) {
                const loginId = snap.loginId;
                const dispose = subscribeChannelEvents(
                  { kind: "channels", loginId },
                  (event) => {
                    if (
                      event.type !== "login_update" ||
                      event.snapshot.loginId !== loginId
                    ) {
                      return;
                    }
                    if (current(mount) && mount.consumer) {
                      mount.consumer.emitEvent({
                        type: "invalidated",
                        reason: "channel_login_update",
                        domains: ["channels"],
                        objectIds: [loginId],
                        accessChanged: false,
                      });
                    }
                    if (
                      isTerminalChannelLoginStatus(event.snapshot.status) &&
                      mount.disposeChannelLoginStream === dispose
                    ) {
                      mount.disposeChannelLoginStream = undefined;
                      dispose();
                    }
                  },
                  {
                    onOpen: () => {
                      queueMicrotask(() => {
                        if (!current(mount) || !mount.consumer) return;
                        mount.consumer.emitEvent({
                          type: "invalidated",
                          reason: "channel_login_sync",
                          domains: ["channels"],
                          objectIds: [loginId],
                          accessChanged: false,
                        });
                      });
                    },
                  },
                );
                mount.disposeChannelLoginStream = dispose;
              }
            } else if (
              (method === "sharing.channels.wechat.get" ||
                method === "sharing.channels.wechat.verify") &&
              res &&
              typeof res === "object"
            ) {
              const snap = res as { status?: unknown };
              if (isTerminalChannelLoginStatus(snap.status)) {
                mount.disposeChannelLoginStream?.();
                mount.disposeChannelLoginStream = undefined;
              }
            }
            return res;
          },
          copyText:
            plan.routerPorts.copyText ??
            (async (text) => {
              try {
                if (
                  typeof navigator !== "undefined" &&
                  navigator.clipboard &&
                  typeof navigator.clipboard.writeText === "function"
                ) {
                  await navigator.clipboard.writeText(text);
                  return { copied: true };
                }
              } catch {
                /* Host clipboard may be unavailable or denied; let guest fall back. */
              }
              return { copied: false };
            }),
          discussionsEnabled: plan.routerPorts.discussionsEnabled,
          ...(plan.routerPorts.discussions
            ? {
                discussions: async (request, signal) => {
                  const frameEl =
                    container.current?.querySelector<HTMLIFrameElement>(
                      "iframe.cognitive-application-frame",
                    ) ?? container.current?.querySelector("iframe");
                  let translatedRect = request.rect;
                  if (request.rect && frameEl) {
                    const frameRect = frameEl.getBoundingClientRect();
                    translatedRect = {
                      left: request.rect.left + frameRect.left,
                      top: request.rect.top + frameRect.top,
                      width: request.rect.width,
                      height: request.rect.height,
                    };
                  }
                  return plan.routerPorts.discussions!(
                    translatedRect
                      ? { ...request, rect: translatedRect }
                      : request,
                    signal,
                  );
                },
              }
            : {}),
          setToolbarActions: (actions) => {
            if (!current(mount)) return;
            setToolbarActions(actions);
            plan.routerPorts.setToolbarActions?.(actions);
          },
          setSurfaceContext: (surfaceContext) => {
            if (!current(mount)) return;
            props.onSurfaceContextChange?.(surfaceContext);
            plan.routerPorts.setSurfaceContext?.(surfaceContext);
          },
          setInspectorPanel: (panel) => {
            if (!current(mount)) return;
            props.onInspectorPanelChange?.(panel);
            plan.routerPorts.setInspectorPanel?.(panel);
          },
        },
        current: () => current(mount),
        signal: mount.controller.signal,
        presentation: props.presentation,
        onRetire: () => failed(mount),
      });
      mount.consumer = consumer;
      if (props.inspectorActionRef) {
        props.inspectorActionRef.current = (actionId, itemId) => {
          if (current(mount)) {
            mount.consumer?.emitInspectorAction(actionId, itemId);
          }
        };
      }
      if (!mount.live) {
        consumer.retire();
        return;
      }
      // Only this component's own outer iframe, never guest Document contents.
      for (const child of container.current.children)
        if (child instanceof HTMLIFrameElement)
          child.className = "cognitive-application-frame";
      void consumer.ready.then((ready) => {
        if (!mount.live || mounted.current !== mount) return;
        if (!ready || !current(mount)) failed(mount);
        else setReadyPlan(plan);
      });
    } catch {
      failed(mount);
    }
  }, [plan]);

  useEffect(() => {
    const mount = mounted.current;
    if (!mount?.live || mount.plan !== plan || !mount.consumer) return;
    void mount.consumer.updatePresentation(props.presentation).catch(() => {
      failed(mount);
    });
  }, [plan, props.presentation]);

  useEffect(() => {
    setToolbarActions([]);
    setMenuOpen(false);
  }, [plan]);

  useEffect(() => {
    if (!props.toolbarTarget) {
      setMenuOpen(false);
    }
  }, [props.toolbarTarget]);

  useEffect(() => {
    const mount = mounted.current;
    if (
      !mount?.live ||
      mount.plan !== plan ||
      !mount.consumer ||
      !props.invalidationEvent
    )
      return;
    mount.consumer.emitEvent(props.invalidationEvent);
  }, [plan, props.invalidationEvent]);

  const lastInvalidationRev = useRef<number | undefined>(
    props.invalidationRevision,
  );
  useEffect(() => {
    if (
      props.invalidationRevision === undefined ||
      lastInvalidationRev.current === props.invalidationRevision
    ) {
      return;
    }
    lastInvalidationRev.current = props.invalidationRevision;
    const mount = mounted.current;
    if (!mount?.live || mount.plan !== plan || !mount.consumer) return;
    mount.consumer.emitEvent({
      type: "invalidated",
      reason: "host_update",
      domains: ["sharing", "channels", "workspace", "private-store"],
      accessChanged: false,
    });
  }, [plan, props.invalidationRevision]);

  const lastConversationInvalidationRev = useRef<number | undefined>(
    props.conversationInvalidationRevision,
  );
  useEffect(() => {
    if (
      props.conversationInvalidationRevision === undefined ||
      lastConversationInvalidationRev.current ===
        props.conversationInvalidationRevision
    ) {
      return;
    }
    lastConversationInvalidationRev.current =
      props.conversationInvalidationRevision;
    const mount = mounted.current;
    if (!mount?.live || mount.plan !== plan || !mount.consumer) return;
    mount.consumer.emitEvent({
      type: "invalidated",
      reason: "discussion_update",
      domains: ["conversations"],
      accessChanged: false,
    });
  }, [plan, props.conversationInvalidationRevision]);

  const closeMenu = useCallback((restoreFocus = false) => {
    setMenuOpen(false);
    if (restoreFocus) {
      queueMicrotask(() => menuTriggerRef.current?.focus());
    }
  }, []);

  const toggleMenu = useCallback(() => {
    setMenuOpen((prev) => {
      if (prev) return false;
      const rect = menuTriggerRef.current?.getBoundingClientRect();
      if (rect && typeof window !== "undefined") {
        setMenuCoords({
          top: Math.round(rect.bottom + 6),
          right: Math.max(8, Math.round(window.innerWidth - rect.right)),
        });
      }
      return true;
    });
  }, []);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (
        target &&
        (menuRef.current?.contains(target) ||
          menuTriggerRef.current?.contains(target))
      ) {
        return;
      }
      setMenuOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        closeMenu(true);
      }
    };
    const onDismiss = () => setMenuOpen(false);
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("resize", onDismiss);
    window.addEventListener("blur", onDismiss);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("resize", onDismiss);
      window.removeEventListener("blur", onDismiss);
    };
  }, [menuOpen, closeMenu]);

  const renderToolbarNodes = (): ReactNode[] => {
    const nodes: ReactNode[] = [];
    let i = 0;
    while (i < toolbarActions.length) {
      const action = toolbarActions[i]!;
      if (action.kind === "segmented") {
        const group: DeclarativeToolbarAction[] = [];
        while (
          i < toolbarActions.length &&
          toolbarActions[i]!.kind === "segmented"
        ) {
          group.push(toolbarActions[i]!);
          i++;
        }
        nodes.push(
          <div
            key={`seg-${group[0]!.id}`}
            className="cognitive-toolbar-segment"
            role="group"
          >
            {group.map((item) => {
              const Icon = item.icon ? TOOLBAR_ICONS[item.icon] : undefined;
              return (
                <Button
                  key={item.id}
                  variant="ghost"
                  size="sm"
                  className={
                    item.active
                      ? "cognitive-toolbar-segment-item is-active"
                      : "cognitive-toolbar-segment-item"
                  }
                  aria-pressed={Boolean(item.active)}
                  disabled={item.disabled}
                  onClick={() =>
                    mounted.current?.consumer?.emitToolbarAction(item.id)
                  }
                >
                  {Icon && <Icon className="h-3.5 w-3.5" aria-hidden={true} />}
                  <span>{item.label}</span>
                </Button>
              );
            })}
          </div>,
        );
        continue;
      }
      i++;
      const Icon = action.icon ? TOOLBAR_ICONS[action.icon] : undefined;
      const isIconOnly =
        action.display === "icon" ||
        (!action.display &&
          action.kind === "button" &&
          action.icon === "refresh" &&
          !action.active);
      if (isIconOnly && Icon) {
        nodes.push(
          <Button
            key={action.id}
            variant={action.variant ?? "ghost"}
            size="icon-sm"
            className="icon-button"
            aria-label={action.label}
            title={action.label}
            aria-pressed={action.active ? true : undefined}
            disabled={action.disabled}
            onClick={() =>
              mounted.current?.consumer?.emitToolbarAction(action.id)
            }
          >
            <Icon className="h-4 w-4" aria-hidden={true} />
          </Button>,
        );
      } else {
        const resolvedVariant =
          action.variant ?? (action.active ? "primary" : "secondary");
        nodes.push(
          <Button
            key={action.id}
            variant={resolvedVariant}
            size="sm"
            aria-pressed={
              action.active && resolvedVariant !== "primary" ? true : undefined
            }
            disabled={action.disabled}
            onClick={() =>
              mounted.current?.consumer?.emitToolbarAction(action.id)
            }
          >
            {action.display !== "label" && Icon && (
              <Icon className="h-3.5 w-3.5" aria-hidden={true} />
            )}
            <span>{action.label}</span>
          </Button>,
        );
      }
    }
    return nodes;
  };

  const failedCurrent = failedPlan === plan;
  const showDocument = executable && !failedCurrent;
  const handshaking = showDocument && readyPlan !== plan;
  const loadingState = props.status === "loading" || handshaking;
  const message = failedCurrent
    ? t("applications.document.unavailable")
    : props.message ||
      (loadingState ? t("applications.document.loading") : "");
  return (
    <section className="application-host">
      {props.toolbarTarget &&
        createPortal(
          <div className="cognitive-document-toolbar ml-auto flex items-center gap-1.5">
            {renderToolbarNodes()}
            <Button
              ref={menuTriggerRef}
              variant="ghost"
              size="icon-sm"
              className="icon-button"
              aria-label={t("applications.document.moreActions")}
              title={t("applications.document.moreActions")}
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              onClick={toggleMenu}
            >
              <MoreHorizontal className="h-4 w-4" aria-hidden={true} />
            </Button>
          </div>,
          props.toolbarTarget,
        )}
      {menuOpen &&
        typeof document !== "undefined" &&
        createPortal(
          <PopoverSurface
            ref={menuRef}
            role="menu"
            className="cognitive-document-menu"
            style={{
              position: "fixed",
              top: menuCoords.top,
              right: menuCoords.right,
            }}
          >
            <Button
              variant="ghost"
              size="sm"
              role="menuitem"
              className="cognitive-document-menu-item"
              onClick={() => {
                setMenuOpen(false);
                props.onRetry();
              }}
            >
              <RotateCw className="h-3.5 w-3.5" aria-hidden={true} />
              <span>{t("applications.document.refresh")}</span>
            </Button>
            <Button
              variant="ghost"
              size="sm"
              role="menuitem"
              className="cognitive-document-menu-item"
              onClick={() => {
                setMenuOpen(false);
                props.onClose();
              }}
            >
              <X className="h-3.5 w-3.5" aria-hidden={true} />
              <span>{t("applications.document.close")}</span>
            </Button>
          </PopoverSurface>,
          document.body,
        )}
      <div
        ref={container}
        className="application-pane cognitive-document-container"
        hidden={!showDocument}
      />
      {message && (
        <div
          className={
            handshaking
              ? "empty-state cognitive-document-overlay"
              : "empty-state"
          }
        >
          <p
            role={
              failedCurrent || props.status === "error" ? "alert" : "status"
            }
          >
            {message}
          </p>
          {(!showDocument || failedCurrent || loadingState) && (
            <div className="empty-state-actions">
              {!loadingState && (
                <Button
                  unstyled
                  type="button"
                  className="secondary-action"
                  onClick={props.onRetry}
                >
                  {t("applications.common.retry")}
                </Button>
              )}
              <Button
                unstyled
                type="button"
                className="secondary-action"
                onClick={props.onClose}
              >
                {t("applications.common.back")}
              </Button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
