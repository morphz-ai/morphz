import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { ArrowLeft, ArrowRight, Cloud, Laptop, Sparkles, X } from "lucide-react";
import { Button, Input } from "./components/ui/index.js";
import { formatCloudAccountLabel } from "./cloud-account-label.js";
import type { DesktopCloudState } from "./desktop.js";
import {
  StartupButterflyStage,
  useForegroundButterflyClaim,
} from "./StartupButterflyStage.js";
import type { StartupButterflyHandle } from "./startup-butterfly-engine.js";
import { t, useLocale } from "./i18n/index.js";

export type GuidedTourStepSpec = {
  id: string;
  selector: string;
  title: string;
  description: string;
  preferSide: "right" | "top" | "bottom" | "left";
};

export function getDefaultButterflyTourSteps(): readonly GuidedTourStepSpec[] {
  return [
    {
      id: "cloud-mode",
      selector: ".desktop-cloud-trigger",
      title: t("shell.onboarding.tourCloudTitle"),
      description: t("shell.onboarding.tourCloudDesc"),
      preferSide: "right",
    },
    {
      id: "appearance",
      selector: ".appearance-trigger",
      title: t("shell.onboarding.tourAppearanceTitle"),
      description: t("shell.onboarding.tourAppearanceDesc"),
      preferSide: "right",
    },
    {
      id: "navigation",
      selector: ".sidebar-navigation nav",
      title: t("shell.onboarding.tourNavTitle"),
      description: t("shell.onboarding.tourNavDesc"),
      preferSide: "right",
    },
    {
      id: "composer",
      selector: "#global-composer",
      title: t("shell.onboarding.tourComposerTitle"),
      description: t("shell.onboarding.tourComposerDesc"),
      preferSide: "top",
    },
    {
      id: "apps-dock",
      selector: ".application-dock-slot",
      title: t("shell.onboarding.tourAppsTitle"),
      description: t("shell.onboarding.tourAppsDesc"),
      preferSide: "top",
    },
  ];
}

type ResolvedTourStep = GuidedTourStepSpec & {
  rect: DOMRect;
};

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined") return false;
  if (document.documentElement.dataset.appMotion === "reduce") return true;
  return (
    window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches ?? false
  );
}

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

function measureVisibleTourSteps(
  steps: readonly GuidedTourStepSpec[],
): ResolvedTourStep[] {
  if (typeof document === "undefined") return [];
  const vw = window.innerWidth || 1280;
  const vh = window.innerHeight || 800;
  const resolved: ResolvedTourStep[] = [];
  for (const step of steps) {
    const el = document.querySelector(step.selector);
    if (!(el instanceof HTMLElement)) continue;
    const rect = el.getBoundingClientRect();
    if (rect.width < 8 || rect.height < 8) continue;
    if (
      rect.bottom < 0 ||
      rect.right < 0 ||
      rect.top > vh ||
      rect.left > vw
    ) {
      continue;
    }
    resolved.push({ ...step, rect });
  }
  return resolved;
}

function computeTourPlacement(
  rect: DOMRect,
  preferSide: GuidedTourStepSpec["preferSide"],
  vw: number,
  vh: number,
): {
  cardLeft: number;
  cardTop: number;
  cardWidth: number;
  butterflyX: number;
  butterflyY: number;
  perchTilt: number;
} {
  const pad = 16;
  const spotlightPad = 6;
  const spotLeft = rect.left - spotlightPad;
  const spotRight = rect.right + spotlightPad;
  const spotTop = rect.top - spotlightPad;
  const spotBottom = rect.bottom + spotlightPad;
  const cardWidth = Math.min(340, Math.max(260, vw - pad * 2));
  const estCardHeight = 208;

  let side = preferSide;
  if (side === "right" && spotRight + 86 + cardWidth > vw - pad) {
    side = rect.top > vh * 0.45 ? "top" : "bottom";
  }
  if (side === "top" && rect.top - estCardHeight - 56 < pad) {
    side = "bottom";
  }

  let cardLeft = pad;
  let cardTop = pad;
  let butterflyX = vw * 0.5;
  let butterflyY = vh * 0.42;
  let perchTilt = 0.28;

  if (side === "right") {
    if (rect.height <= 64) {
      butterflyX = clamp(spotRight + 24, 52, vw - 52);
      butterflyY = clamp(spotBottom + 28, 56, vh - 56);
      perchTilt = 0.42;
      cardLeft = clamp(spotRight + 74, pad, vw - cardWidth - pad);
      cardTop = clamp(rect.top, pad, vh - estCardHeight - pad);
    } else {
      butterflyX = clamp(spotRight + 38, 52, vw - 52);
      butterflyY = clamp(
        rect.top + Math.min(44, rect.height * 0.25),
        56,
        vh - 56,
      );
      perchTilt = 0.36;
      cardLeft = clamp(spotRight + 86, pad, vw - cardWidth - pad);
      cardTop = clamp(
        rect.top + Math.min(18, rect.height * 0.18),
        pad,
        vh - estCardHeight - pad,
      );
    }
  } else if (side === "left") {
    butterflyX = clamp(spotLeft - 38, 52, vw - 52);
    butterflyY = clamp(rect.top + 28, 56, vh - 56);
    perchTilt = -0.34;
    cardLeft = clamp(spotLeft - cardWidth - 86, pad, vw - cardWidth - pad);
    cardTop = clamp(rect.top, pad, vh - estCardHeight - pad);
  } else if (side === "top") {
    cardLeft = clamp(
      rect.left + rect.width * 0.5 - cardWidth * 0.5,
      pad,
      vw - cardWidth - pad,
    );
    if (rect.width >= cardWidth + 112) {
      cardTop = clamp(
        rect.top - estCardHeight - 24,
        pad,
        vh - estCardHeight - pad,
      );
      const rightSlot = cardLeft + cardWidth + 56;
      const leftSlot = cardLeft - 56;
      const useRightSlot = rightSlot <= rect.right - 36;
      butterflyX = useRightSlot
        ? clamp(rightSlot, 52, vw - 52)
        : clamp(Math.max(rect.left + 44, leftSlot), 52, vw - 52);
      butterflyY = clamp(rect.top - 6, 56, vh - 56);
      perchTilt = useRightSlot ? 0.28 : -0.28;
    } else if (spotRight + 86 <= vw) {
      cardTop = clamp(
        rect.top - estCardHeight - 28,
        pad,
        vh - estCardHeight - pad,
      );
      butterflyX = clamp(spotRight + 38, 52, vw - 52);
      butterflyY = clamp(rect.top + rect.height * 0.5 - 6, 56, vh - 56);
      perchTilt = 0.34;
    } else {
      cardTop = clamp(
        rect.top - estCardHeight - 76,
        pad,
        vh - estCardHeight - pad,
      );
      butterflyX = clamp(rect.right - 20, 52, vw - 52);
      butterflyY = clamp(spotTop - 32, 56, vh - 56);
      perchTilt = 0.28;
    }
  } else {
    cardLeft = clamp(
      rect.left + rect.width * 0.5 - cardWidth * 0.5,
      pad,
      vw - cardWidth - pad,
    );
    butterflyX =
      spotRight + 74 <= vw
        ? clamp(spotRight + 32, 52, vw - 52)
        : clamp(rect.right - 20, 52, vw - 52);
    butterflyY = clamp(spotBottom + 30, 56, vh - 56);
    cardTop = clamp(spotBottom + 72, pad, vh - estCardHeight - pad);
    perchTilt = 0.28;
  }

  return { cardLeft, cardTop, cardWidth, butterflyX, butterflyY, perchTilt };
}

export function FirstLaunchWelcomeOverlay({
  open,
  cloudState,
  preview = false,
  instantReveal = false,
  isMacDesktop = false,
  enable3D = true,
  onVisualReady,
  onChooseLocal,
  onCompletedCloud,
  onCancelPreview,
}: {
  open: boolean;
  cloudState: DesktopCloudState | null;
  preview?: boolean;
  instantReveal?: boolean;
  isMacDesktop?: boolean;
  enable3D?: boolean;
  onVisualReady?: () => void;
  onChooseLocal: () => void | Promise<void>;
  onCompletedCloud?: () => void;
  onCancelPreview?: () => void;
}) {
  useLocale();
  useForegroundButterflyClaim(open);
  const cloudBridge =
    typeof window !== "undefined" ? window.morphzDesktop?.cloud : undefined;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [inviteCode, setInviteCode] = useState("");
  const [exiting, setExiting] = useState(false);
  const prevHasSessionRef = useRef(Boolean(cloudState?.hasSession));

  useEffect(() => {
    if (!open) {
      setError("");
      setBusy(false);
      setExiting(false);
      prevHasSessionRef.current = Boolean(cloudState?.hasSession);
    }
  }, [open, cloudState?.hasSession]);

  // If user is previewing the welcome stage and completes a fresh cloud login, close preview cleanly
  useEffect(() => {
    if (!open || !preview) return;
    if (
      !prevHasSessionRef.current &&
      cloudState?.hasSession &&
      !cloudState.account?.inviteRequired
    ) {
      onCompletedCloud?.();
    }
    prevHasSessionRef.current = Boolean(cloudState?.hasSession);
  }, [open, preview, cloudState, onCompletedCloud]);

  if (!open) return null;

  const waitingLogin = Boolean(cloudState?.loginFlow);
  const needsInvite = Boolean(
    cloudBridge &&
      cloudState?.account?.inviteRequired &&
      cloudState?.hasSession &&
      !waitingLogin,
  );

  async function handleChooseLocal() {
    if (busy || exiting) return;
    setError("");
    setBusy(true);
    try {
      if (waitingLogin && cloudBridge) {
        await cloudBridge.cancelLogin().catch(() => {});
      }
      setExiting(true);
      await onChooseLocal();
    } catch (e) {
      setExiting(false);
      setError(
        e instanceof Error
          ? e.message
          : t("shell.onboarding.switchLocalFailed"),
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleStartCloudLogin() {
    if (!cloudBridge || busy) return;
    setError("");
    setBusy(true);
    try {
      await cloudBridge.startLogin(
        (cloudState?.accounts?.length ?? 0) > 0
          ? { prompt: "select_account" }
          : undefined,
      );
    } catch (e) {
      setError(
        e instanceof Error
          ? e.message
          : t("shell.onboarding.startCloudLoginFailed"),
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleRedeemInvite(e: React.FormEvent) {
    e.preventDefault();
    if (!cloudBridge || busy || !inviteCode.trim()) return;
    setError("");
    setBusy(true);
    try {
      const next = await cloudBridge.redeemInvite(
        inviteCode.trim(),
        cloudState?.activeAccountId ?? undefined,
      );
      if (!next.account?.inviteRequired) {
        onCompletedCloud?.();
      }
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : t("shell.onboarding.inviteFailed"),
      );
    } finally {
      setBusy(false);
    }
  }

  const footer = (
    <div
      className="welcome-footer-shell"
      role="region"
      aria-label={t("shell.onboarding.firstLaunchRegion")}
    >
      <p className="welcome-subtitle">{t("shell.onboarding.subtitle")}</p>

      {needsInvite ? (
        <form className="welcome-login-strip" onSubmit={handleRedeemInvite}>
          <span className="welcome-login-text">
            {t("shell.onboarding.signedInNeedInvite", {
              login: cloudState?.account?.githubLogin || formatCloudAccountLabel(cloudState?.account),
            })}
          </span>
          <div className="welcome-invite-row">
            <Input
              aria-label={t("shell.onboarding.inviteCodeAria")}
              value={inviteCode}
              onChange={(e) => setInviteCode(e.target.value)}
              placeholder={t("shell.onboarding.inviteCodePlaceholder")}
              disabled={busy}
            />
            <Button
              unstyled
              type="submit"
              className="welcome-action-primary"
              disabled={busy || !inviteCode.trim()}
            >
              {t("shell.onboarding.enableCloud")}
            </Button>
            <Button
              unstyled
              type="button"
              className="welcome-action-secondary"
              disabled={busy}
              onClick={() => void handleChooseLocal()}
            >
              {t("shell.onboarding.useLocalFirst")}
            </Button>
          </div>
        </form>
      ) : waitingLogin && cloudState?.loginFlow ? (
        <div className="welcome-login-strip">
          <span className="welcome-login-text">
            {cloudState.loginFlow.userCode
              ? t("shell.onboarding.browserAuthCode", {
                  code: cloudState.loginFlow.userCode,
                })
              : t("shell.onboarding.browserAuth")}
          </span>
          <div className="welcome-actions">
            {window.morphzDesktop?.openExternal && (
              <Button
                unstyled
                type="button"
                className="welcome-action-primary"
                onClick={() =>
                  void window.morphzDesktop?.openExternal?.(
                    cloudState.loginFlow!.authorizeUrl,
                  )
                }
              >
                {t("shell.onboarding.reopenBrowser")}
              </Button>
            )}
            <Button
              unstyled
              type="button"
              className="welcome-action-secondary"
              disabled={busy}
              onClick={() => void cloudBridge?.cancelLogin()}
            >
              {t("shell.onboarding.cancelLogin")}
            </Button>
            <Button
              unstyled
              type="button"
              className="welcome-action-secondary"
              disabled={busy}
              onClick={() => void handleChooseLocal()}
            >
              {t("shell.onboarding.useLocalFirst")}
            </Button>
          </div>
        </div>
      ) : (
        <div className="welcome-actions">
          {cloudBridge && (
            <Button
              unstyled
              type="button"
              className="welcome-action-primary"
              disabled={busy}
              onClick={() => void handleStartCloudLogin()}
            >
              <Cloud size={16} aria-hidden="true" />
              <span>{t("shell.onboarding.loginCloud")}</span>
            </Button>
          )}
          <Button
            unstyled
            type="button"
            className="welcome-action-secondary"
            disabled={busy}
            onClick={() => void handleChooseLocal()}
          >
            <Laptop size={16} aria-hidden="true" />
            <span>{t("shell.onboarding.useLocalFirst")}</span>
          </Button>
          {preview && onCancelPreview && (
            <Button
              unstyled
              type="button"
              className="welcome-action-ghost"
              disabled={busy}
              onClick={onCancelPreview}
            >
              {t("shell.onboarding.back")}
            </Button>
          )}
        </div>
      )}

      {(error || cloudState?.error) && (
        <p className="welcome-error" role="alert">
          {error || cloudState?.error}
        </p>
      )}
      <p className="welcome-footnote">{t("shell.onboarding.footnote")}</p>
    </div>
  );

  return (
    <div
      className="welcome-butterfly-overlay"
      data-testid="first-launch-welcome"
      data-instant={instantReveal ? "true" : undefined}
      data-exiting={exiting ? "true" : undefined}
      data-desktop={isMacDesktop ? "mac" : undefined}
    >
      {isMacDesktop && (
        <div className="startup-window-drag-region" aria-hidden="true" />
      )}
      <StartupButterflyStage
        statusText=""
        theme="dark"
        enable3D={enable3D}
        instantReveal={instantReveal}
        onVisualReady={onVisualReady}
        footer={footer}
      />
    </div>
  );
}

export function ButterflyGuidedTour({
  open,
  theme = "dark",
  steps,
  onFinish,
}: {
  open: boolean;
  theme?: "dark" | "light";
  steps?: readonly GuidedTourStepSpec[];
  onFinish: () => void;
}) {
  const locale = useLocale();
  const effectiveSteps = useMemo(
    () => steps ?? getDefaultButterflyTourSteps(),
    [steps, locale],
  );
  useForegroundButterflyClaim(open);
  const layerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const handleRef = useRef<StartupButterflyHandle | null>(null);
  const [reducedMotion, setReducedMotion] = useState(prefersReducedMotion);
  const [webglFailed, setWebglFailed] = useState(false);
  const [ready3D, setReady3D] = useState(false);
  const [resolvedSteps, setResolvedSteps] = useState<ResolvedTourStep[]>([]);
  const [stepIndex, setStepIndex] = useState(0);
  const [viewport, setViewport] = useState(() => ({
    width: typeof window !== "undefined" ? window.innerWidth : 1280,
    height: typeof window !== "undefined" ? window.innerHeight : 800,
  }));

  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    const sync = () => setReducedMotion(prefersReducedMotion());
    sync();
    mq.addEventListener("change", sync);
    const observer = new MutationObserver(sync);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-app-motion"],
    });
    return () => {
      mq.removeEventListener("change", sync);
      observer.disconnect();
    };
  }, []);

  const refreshSteps = useCallback(() => {
    setViewport({
      width: window.innerWidth || 1280,
      height: window.innerHeight || 800,
    });
    const next = measureVisibleTourSteps(effectiveSteps);
    setResolvedSteps(next);
    setStepIndex((idx) =>
      next.length === 0 ? 0 : Math.min(idx, next.length - 1),
    );
  }, [effectiveSteps]);

  useLayoutEffect(() => {
    if (!open) {
      setStepIndex(0);
      setResolvedSteps([]);
      return;
    }
    setWebglFailed(false);
    refreshSteps();
    const ro = new ResizeObserver(() => refreshSteps());
    ro.observe(document.body);
    window.addEventListener("resize", refreshSteps, { passive: true });
    window.addEventListener("scroll", refreshSteps, true);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", refreshSteps);
      window.removeEventListener("scroll", refreshSteps, true);
    };
  }, [open, refreshSteps]);

  const currentStep = resolvedSteps[stepIndex] ?? null;
  const placement = useMemo(() => {
    if (!currentStep) return null;
    return computeTourPlacement(
      currentStep.rect,
      currentStep.preferSide,
      viewport.width,
      viewport.height,
    );
  }, [currentStep, viewport.width, viewport.height]);

  const placementRef = useRef(placement);
  placementRef.current = placement;
  const themeRef = useRef(theme);
  themeRef.current = theme;

  const shouldRender3D = open && !reducedMotion && !webglFailed && Boolean(currentStep);

  useEffect(() => {
    if (!shouldRender3D) {
      setReady3D(false);
      return;
    }
    const container = layerRef.current;
    const canvas = canvasRef.current;
    if (!container || !canvas) return;

    let cancelled = false;
    let mounted: StartupButterflyHandle | null = null;
    setReady3D(false);

    const initial = placementRef.current;
    void import("./startup-butterfly-engine.js")
      .then(({ mountStartupButterflyEngine }) => {
        if (cancelled) return null;
        return mountStartupButterflyEngine({
          canvas,
          container,
          mode: "tour",
          shouldStart: () => !cancelled,
          theme: themeRef.current,
          butterflyScale: 0.23,
          initialTourTarget: initial
            ? {
                x: initial.butterflyX,
                y: initial.butterflyY,
                perchTilt: initial.perchTilt,
              }
            : undefined,
          onFirstFrame: () => {
            if (!cancelled) setReady3D(true);
          },
          onWebGLError: () => {
            if (!cancelled) setWebglFailed(true);
          },
        });
      })
      .then((handle) => {
        if (cancelled) {
          handle?.dispose();
          return;
        }
        if (!handle) {
          setWebglFailed(true);
          return;
        }
        mounted = handle;
        handleRef.current = handle;
        const latest = placementRef.current;
        if (latest) {
          handle.setTourTarget?.(
            latest.butterflyX,
            latest.butterflyY,
            latest.perchTilt,
          );
        }
      })
      .catch(() => {
        if (!cancelled) setWebglFailed(true);
      });

    return () => {
      cancelled = true;
      handleRef.current = null;
      mounted?.dispose();
    };
  }, [shouldRender3D]);

  useEffect(() => {
    if (placement) {
      handleRef.current?.setTourTarget?.(
        placement.butterflyX,
        placement.butterflyY,
        placement.perchTilt,
      );
    }
  }, [placement?.butterflyX, placement?.butterflyY, placement?.perchTilt]);

  useEffect(() => {
    handleRef.current?.setTheme?.(theme);
  }, [theme]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onFinish();
      } else if (event.key === "ArrowRight" || event.key === "Enter") {
        event.preventDefault();
        if (stepIndex >= resolvedSteps.length - 1) {
          onFinish();
        } else {
          setStepIndex((i) => Math.min(resolvedSteps.length - 1, i + 1));
        }
      } else if (event.key === "ArrowLeft") {
        event.preventDefault();
        setStepIndex((i) => Math.max(0, i - 1));
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, stepIndex, resolvedSteps.length, onFinish]);

  if (!open || !currentStep || !placement) return null;

  const isFirst = stepIndex === 0;
  const isLast = stepIndex >= resolvedSteps.length - 1;
  const spotlightPad = 6;

  return (
    <div
      ref={layerRef}
      className="butterfly-tour-layer"
      data-testid="butterfly-guided-tour"
      data-theme={theme}
      data-step-id={currentStep.id}
      data-step-index={stepIndex}
      data-ready-3d={ready3D ? "true" : "false"}
      role="dialog"
      aria-modal="false"
      aria-label={t("shell.onboarding.tourDialogAria")}
    >
      <div
        className="butterfly-tour-spotlight"
        aria-hidden="true"
        style={{
          left: Math.max(0, currentStep.rect.left - spotlightPad),
          top: Math.max(0, currentStep.rect.top - spotlightPad),
          width: currentStep.rect.width + spotlightPad * 2,
          height: currentStep.rect.height + spotlightPad * 2,
        }}
      />
      {shouldRender3D && (
        <canvas
          ref={canvasRef}
          className="butterfly-tour-canvas"
          aria-hidden="true"
        />
      )}
      <section
        className="butterfly-tour-card"
        style={{
          left: placement.cardLeft,
          top: placement.cardTop,
          width: placement.cardWidth,
        }}
      >
        <div className="butterfly-tour-card-head">
          <span className="butterfly-tour-badge">
            <Sparkles size={13} aria-hidden="true" />
            <span>
              {stepIndex + 1} / {resolvedSteps.length}
            </span>
          </span>
          <Button
            unstyled
            type="button"
            className="butterfly-tour-close"
            aria-label={t("shell.onboarding.tourSkipAria")}
            onClick={onFinish}
          >
            <X size={14} aria-hidden="true" />
          </Button>
        </div>
        <h3 className="butterfly-tour-title">{currentStep.title}</h3>
        <p className="butterfly-tour-desc">{currentStep.description}</p>
        <div className="butterfly-tour-actions">
          <Button
            unstyled
            type="button"
            className="butterfly-tour-skip"
            onClick={onFinish}
          >
            {t("shell.onboarding.tourSkip")}
          </Button>
          <div className="butterfly-tour-nav">
            {!isFirst && (
              <Button
                unstyled
                type="button"
                className="butterfly-tour-btn"
                onClick={() => setStepIndex((i) => Math.max(0, i - 1))}
              >
                <ArrowLeft size={14} aria-hidden="true" />
                <span>{t("shell.onboarding.tourPrev")}</span>
              </Button>
            )}
            <Button
              unstyled
              type="button"
              className="butterfly-tour-btn butterfly-tour-btn-primary"
              onClick={() => {
                if (isLast) {
                  onFinish();
                } else {
                  setStepIndex((i) =>
                    Math.min(resolvedSteps.length - 1, i + 1),
                  );
                }
              }}
            >
              <span>
                {isLast
                  ? t("shell.onboarding.tourFinish")
                  : t("shell.onboarding.tourNext")}
              </span>
              {!isLast && <ArrowRight size={14} aria-hidden="true" />}
            </Button>
          </div>
        </div>
      </section>
    </div>
  );
}
