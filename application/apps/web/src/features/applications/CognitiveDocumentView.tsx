import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type {
  AppInvalidationMessage,
  DeclarativeToolbarAction,
} from "../../../../../packages/cognitive-app-sdk/src/browser-wire.js";
import type { CognitiveAppViewUi } from "../../../../../packages/core/src/cognitive-app-view-api.js";
import type { CognitiveBrowserRouterPorts } from "../../host/cognitive-browser-router.js";
import {
  createCognitiveDocumentConsumer,
  type CognitiveDocumentPresentation,
} from "../../host/cognitive-document-consumer.js";
import { Button } from "../../components/ui/index.js";
import { t, useLocale } from "../../i18n/index.js";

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
  onRetry(): void;
  onClose(): void;
}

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
};

/** React lifetime/presentation leaf only. The parent supplies an authenticated
 * immutable read and a captured real-owner lease; neither props nor ready are
 * authority. This component never launches, binds, grants, closes or sends. */
export function CognitiveDocumentView(props: CognitiveDocumentViewProps) {
  useLocale();
  const container = useRef<HTMLDivElement>(null);
  const mounted = useRef<Mount | null>(null);
  const [failedPlan, setFailedPlan] = useState<Plan | null>(null);
  const [readyPlan, setReadyPlan] = useState<Plan | null>(null);
  const [toolbarActions, setToolbarActions] = useState<
    readonly DeclarativeToolbarAction[]
  >([]);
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
          setToolbarActions: (actions) => {
            if (!current(mount)) return;
            setToolbarActions(actions);
            plan.routerPorts.setToolbarActions?.(actions);
          },
        },
        current: () => current(mount),
        signal: mount.controller.signal,
        presentation: props.presentation,
        onRetire: () => failed(mount),
      });
      mount.consumer = consumer;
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
  }, [plan]);

  useEffect(() => {
    const mount = mounted.current;
    if (!mount?.live || mount.plan !== plan || !mount.consumer || !props.invalidationEvent)
      return;
    mount.consumer.emitEvent(props.invalidationEvent);
  }, [plan, props.invalidationEvent]);

  const lastInvalidationRev = useRef<number | undefined>(props.invalidationRevision);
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
          <div className="cognitive-document-toolbar flex items-center gap-2">
            {toolbarActions.map((action) => (
              <Button
                key={action.id}
                variant={action.active ? "primary" : "secondary"}
                size="sm"
                className={action.active ? "" : "secondary-action"}
                disabled={action.disabled}
                onClick={() => mounted.current?.consumer?.emitToolbarAction(action.id)}
              >
                {action.label}
              </Button>
            ))}
            <Button
              variant="secondary"
              size="sm"
              className="secondary-action"
              onClick={props.onRetry}
            >
              {t("applications.document.refresh")}
            </Button>
            <Button
              variant="secondary"
              size="sm"
              className="secondary-action"
              onClick={props.onClose}
            >
              {t("applications.document.close")}
            </Button>
          </div>,
          props.toolbarTarget,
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
