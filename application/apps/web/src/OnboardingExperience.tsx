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
import type { DesktopCloudState } from "./desktop.js";
import {
  StartupButterflyStage,
  useForegroundButterflyClaim,
} from "./StartupButterflyStage.js";
import type { StartupButterflyHandle } from "./startup-butterfly-engine.js";

export type GuidedTourStepSpec = {
  id: string;
  selector: string;
  title: string;
  description: string;
  preferSide: "right" | "top" | "bottom" | "left";
};

export const DEFAULT_BUTTERFLY_TOUR_STEPS: readonly GuidedTourStepSpec[] = [
  {
    id: "cloud-mode",
    selector: ".desktop-cloud-trigger",
    title: "云端与本地",
    description:
      "登录云端即可多端同步，也支持添加多个账号，或随时切回本地使用。",
    preferSide: "right",
  },
  {
    id: "appearance",
    selector: ".appearance-trigger",
    title: "外观与背景",
    description:
      "自由切换亮色、暗色与主题色，也可以在「光影」「蝴蝶」「纯色」背景间随时切换。",
    preferSide: "right",
  },
  {
    id: "navigation",
    selector: ".sidebar-navigation nav",
    title: "对话、事项与项目",
    description:
      "在对话、事项、内容库、工作台和项目之间一键切换，聊天、文档和待办都集中在这里。",
    preferSide: "right",
  },
  {
    id: "composer",
    selector: "#global-composer",
    title: "随时开始对话",
    description:
      "直接打字、发图片、传文件或语音输入，也可以在这里切换模型，随时提出想法。",
    preferSide: "top",
  },
  {
    id: "apps-dock",
    selector: ".application-dock-slot",
    title: "常用应用随时打开",
    description:
      "写作、阅读、浏览器和剧本工作室等工具都在这里，打开就能用，内容也能直接带进对话。",
    preferSide: "top",
  },
] as const;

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
      setError(e instanceof Error ? e.message : "切换到本地失败，请重试。");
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
      setError(e instanceof Error ? e.message : "发起云端登录失败，请稍后重试。");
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
      setError(err instanceof Error ? err.message : "邀请码验证失败，请检查后重试。");
    } finally {
      setBusy(false);
    }
  }

  const footer = (
    <div
      className="welcome-footer-shell"
      role="region"
      aria-label="首次使用选择"
    >
      <p className="welcome-subtitle">蜕变 · 自演进智能体</p>

      {needsInvite ? (
        <form className="welcome-login-strip" onSubmit={handleRedeemInvite}>
          <span className="welcome-login-text">
            已登录 @{cloudState?.account?.githubLogin}，输入邀请码即可启用云端
          </span>
          <div className="welcome-invite-row">
            <Input
              aria-label="内测邀请码"
              value={inviteCode}
              onChange={(e) => setInviteCode(e.target.value)}
              placeholder="输入邀请码"
              disabled={busy}
            />
            <Button
              unstyled
              type="submit"
              className="welcome-action-primary"
              disabled={busy || !inviteCode.trim()}
            >
              启用云端
            </Button>
            <Button
              unstyled
              type="button"
              className="welcome-action-secondary"
              disabled={busy}
              onClick={() => void handleChooseLocal()}
            >
              先在本地使用
            </Button>
          </div>
        </form>
      ) : waitingLogin && cloudState?.loginFlow ? (
        <div className="welcome-login-strip">
          <span className="welcome-login-text">
            请在浏览器完成 GitHub 授权
            {cloudState.loginFlow.userCode
              ? `（确认码：${cloudState.loginFlow.userCode}）`
              : ""}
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
                重新打开浏览器
              </Button>
            )}
            <Button
              unstyled
              type="button"
              className="welcome-action-secondary"
              disabled={busy}
              onClick={() => void cloudBridge?.cancelLogin()}
            >
              取消登录
            </Button>
            <Button
              unstyled
              type="button"
              className="welcome-action-secondary"
              disabled={busy}
              onClick={() => void handleChooseLocal()}
            >
              先在本地使用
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
              <span>登录云端账号</span>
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
            <span>先在本地使用</span>
          </Button>
          {preview && onCancelPreview && (
            <Button
              unstyled
              type="button"
              className="welcome-action-ghost"
              disabled={busy}
              onClick={onCancelPreview}
            >
              返回
            </Button>
          )}
        </div>
      )}

      {(error || cloudState?.error) && (
        <p className="welcome-error" role="alert">
          {error || cloudState?.error}
        </p>
      )}
      <p className="welcome-footnote">
        本地数据仅保存在当前电脑，之后也可随时登录云端。
      </p>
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
  steps = DEFAULT_BUTTERFLY_TOUR_STEPS,
  onFinish,
}: {
  open: boolean;
  theme?: "dark" | "light";
  steps?: readonly GuidedTourStepSpec[];
  onFinish: () => void;
}) {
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
    const next = measureVisibleTourSteps(steps);
    setResolvedSteps(next);
    setStepIndex((idx) =>
      next.length === 0 ? 0 : Math.min(idx, next.length - 1),
    );
  }, [steps]);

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
      aria-label="Morphz 功能引导"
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
            aria-label="跳过功能引导"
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
            跳过引导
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
                <span>上一步</span>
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
              <span>{isLast ? "开始使用" : "下一步"}</span>
              {!isLast && <ArrowRight size={14} aria-hidden="true" />}
            </Button>
          </div>
        </div>
      </section>
    </div>
  );
}
