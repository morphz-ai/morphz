import { useState } from "react";
import {
  Check,
  ChevronRight,
  ExternalLink,
  Monitor,
  SlidersHorizontal,
} from "lucide-react";
import { ComposerOptions } from "./ComposerOptions.js";
import type { DesktopCloudState } from "./desktop.js";
import { writeDesktopCloudModeHint } from "./StartupButterflyStage.js";
import { Badge, Button, FieldError } from "./components/ui/index.js";

function CloudWorkspaceIcon({
  size = 18,
  className,
}: {
  size?: number;
  className?: string;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.85}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      data-icon="cloud-workspace"
      aria-hidden="true"
    >
      <path d="M 6.2 14.8 C 3.7 14.8 2 13.1 2 10.8 C 2 8.7 3.5 7 5.7 6.7 C 6.5 4 9 2.5 12 2.5 C 15.3 2.5 18 4.6 18.5 7.6 C 20.5 7.9 22 9.4 22 11.3 C 22 13.4 20.3 14.8 18 14.8 Z" />
      <path d="M 12 14.8 V 18.1" />
      <circle cx="12" cy="19.6" r="1.5" />
      <path d="M 6.8 19.6 H 10.5" />
      <path d="M 13.5 19.6 H 17.2" />
    </svg>
  );
}

function workspaceDisplayHost(origin?: string): string {
  if (!origin) return "morphz.ai";
  try {
    return new URL(origin).host || "morphz.ai";
  } catch {
    return "morphz.ai";
  }
}

function friendlyError(cause: unknown, fallback: string): string {
  if (cause instanceof Error && cause.message) {
    if (cause.message.includes("No handler registered for 'cloud:")) {
      return "桌面端主进程尚未更新，请完全退出 Morphz（⌘Q）并重新打开后再试。";
    }
    return cause.message;
  }
  return fallback;
}

export function DesktopCloudMenu({
  state,
  onOpenSettings,
  onHide,
}: {
  state: DesktopCloudState | null;
  onOpenSettings: () => void;
  onHide: () => void;
}) {
  const cloudBridge =
    typeof window !== "undefined" ? window.morphzDesktop?.cloud : undefined;
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState("");

  if (!cloudBridge || state?.lockedToArgs) {
    return null;
  }

  const hasSession = Boolean(state?.hasSession);
  const isCloudMode = hasSession && state?.mode === "cloud";
  const isLoggingIn = !hasSession && Boolean(state?.loginFlow);
  const inviteRequired = hasSession && Boolean(state?.account?.inviteRequired);
  const workspaceHost = workspaceDisplayHost(state?.workspaceOrigin);
  const displayError = actionError || state?.error || "";

  async function runAction(
    action: () => Promise<unknown>,
    fallbackError: string,
  ): Promise<boolean> {
    setBusy(true);
    setActionError("");
    try {
      await action();
      return true;
    } catch (cause) {
      setActionError(friendlyError(cause, fallbackError));
      return false;
    } finally {
      setBusy(false);
    }
  }

  const triggerLabel = isLoggingIn
    ? "正在登录云端…"
    : inviteRequired
      ? "云端账号待激活"
      : isCloudMode
        ? "当前：云端"
        : hasSession
          ? "当前：本地"
          : "Morphz 云端";

  const triggerIcon =
    hasSession && !isCloudMode && !inviteRequired ? (
      <Monitor size={18} strokeWidth={1.85} aria-hidden="true" />
    ) : (
      <CloudWorkspaceIcon size={18} />
    );

  return (
    <ComposerOptions
      label={triggerLabel}
      triggerTitle={triggerLabel}
      menuLabel="云端菜单"
      below
      triggerClassName="icon-button desktop-cloud-trigger"
      triggerIcon={triggerIcon}
      menuClassName="desktop-cloud-menu"
      options={[]}
      onOpenChange={(open) => {
        if (!open) setActionError("");
      }}
      content={(close) => (
        <div className="desktop-cloud-panel">
          {!hasSession && !state?.loginFlow ? (
            <>
              <div className="desktop-cloud-intro">
                <div className="desktop-cloud-title">Morphz 云端</div>
                <p className="desktop-cloud-desc">
                  登录云端后，可在网页和手机随时接续对话。本地数据始终保留。
                </p>
              </div>
              {displayError && <FieldError>{displayError}</FieldError>}
              <div className="desktop-cloud-cta-wrap">
                <Button
                  variant="primary"
                  size="sm"
                  className="w-full justify-center"
                  disabled={busy}
                  onClick={() =>
                    void runAction(
                      () => cloudBridge.startLogin(),
                      "未能发起云端登录。",
                    )
                  }
                >
                  <CloudWorkspaceIcon size={15} />
                  使用 GitHub 登录
                </Button>
              </div>
              <div className="desktop-cloud-divider" role="separator" />
              <Button
                unstyled
                className="desktop-cloud-action desktop-cloud-action-subtle"
                disabled={busy}
                onClick={() => {
                  close();
                  onHide();
                }}
              >
                在顶栏隐藏此入口
              </Button>
            </>
          ) : !hasSession && state?.loginFlow ? (
            <>
              <div className="desktop-cloud-intro">
                <div className="desktop-cloud-title">正在登录云端</div>
                <p className="desktop-cloud-desc">
                  请在打开的浏览器窗口中完成 GitHub 授权。
                </p>
                {state.loginFlow.userCode && (
                  <div className="desktop-cloud-code-row">
                    确认码：
                    <code className="desktop-cloud-code">
                      {state.loginFlow.userCode}
                    </code>
                  </div>
                )}
              </div>
              {displayError && <FieldError>{displayError}</FieldError>}
              <div className="desktop-cloud-cta-wrap">
                <Button
                  variant="secondary"
                  size="sm"
                  className="flex-1 justify-center"
                  disabled={busy}
                  onClick={() =>
                    void runAction(
                      async () => {
                        const openExternal = window.morphzDesktop?.openExternal;
                        if (!openExternal) {
                          throw new Error("当前环境不支持打开外部浏览器。");
                        }
                        await openExternal(state.loginFlow!.authorizeUrl);
                      },
                      "无法打开授权链接。",
                    )
                  }
                >
                  <ExternalLink size={13} aria-hidden="true" />
                  重新打开浏览器
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={busy}
                  onClick={() =>
                    void runAction(
                      () => cloudBridge.cancelLogin(),
                      "取消登录失败。",
                    )
                  }
                >
                  取消
                </Button>
              </div>
            </>
          ) : inviteRequired ? (
            <>
              <div className="desktop-cloud-header">
                <span className="desktop-cloud-identity">
                  <span
                    className="desktop-cloud-status-dot"
                    aria-hidden="true"
                  />
                  <span className="desktop-cloud-account">
                    @{state?.account?.githubLogin}
                  </span>
                </span>
                <Badge variant="outline">待激活</Badge>
              </div>
              <div className="desktop-cloud-intro">
                <p className="desktop-cloud-desc">
                  当前账号需要填写内测邀请码后才可使用云端工作空间。
                </p>
              </div>
              {displayError && <FieldError>{displayError}</FieldError>}
              <div className="desktop-cloud-cta-wrap">
                <Button
                  variant="primary"
                  size="sm"
                  className="w-full justify-center"
                  onClick={() => {
                    close();
                    onOpenSettings();
                  }}
                >
                  前往填写邀请码
                </Button>
              </div>
            </>
          ) : (
            <>
              <div className="desktop-cloud-header">
                <span className="desktop-cloud-identity">
                  <span
                    className="desktop-cloud-status-dot"
                    data-mode={isCloudMode ? "cloud" : "local"}
                    aria-hidden="true"
                  />
                  <span className="desktop-cloud-account">
                    @{state?.account?.githubLogin ?? "已登录"}
                  </span>
                </span>
                <span className="desktop-cloud-host">{workspaceHost}</span>
              </div>
              <div className="desktop-cloud-divider" role="separator" />
              <div
                className="desktop-cloud-modes"
                role="radiogroup"
                aria-label="工作空间模式"
              >
                <Button
                  unstyled
                  role="radio"
                  aria-checked={isCloudMode}
                  className="desktop-cloud-mode-option"
                  disabled={busy}
                  onClick={() => {
                    if (isCloudMode) {
                      close();
                      return;
                    }
                    void runAction(async () => {
                      writeDesktopCloudModeHint("cloud");
                      await cloudBridge.switchMode("cloud");
                      close();
                    }, "切换到云端失败。");
                  }}
                >
                  <CloudWorkspaceIcon
                    size={16}
                    className="desktop-cloud-mode-icon shrink-0"
                  />
                  <span className="desktop-cloud-mode-copy">
                    <strong>云端</strong>
                    <small>多端同步</small>
                  </span>
                  {isCloudMode && (
                    <Check
                      size={14}
                      strokeWidth={2.2}
                      className="desktop-cloud-mode-check shrink-0"
                      aria-hidden="true"
                    />
                  )}
                </Button>
                <Button
                  unstyled
                  role="radio"
                  aria-checked={!isCloudMode}
                  className="desktop-cloud-mode-option"
                  disabled={busy}
                  onClick={() => {
                    if (!isCloudMode) {
                      close();
                      return;
                    }
                    void runAction(async () => {
                      writeDesktopCloudModeHint("local");
                      await cloudBridge.switchMode("local");
                      close();
                    }, "切换到本地失败。");
                  }}
                >
                  <Monitor
                    size={16}
                    strokeWidth={1.85}
                    className="desktop-cloud-mode-icon shrink-0"
                    aria-hidden="true"
                  />
                  <span className="desktop-cloud-mode-copy">
                    <strong>本地</strong>
                    <small>仅存本机</small>
                  </span>
                  {!isCloudMode && (
                    <Check
                      size={14}
                      strokeWidth={2.2}
                      className="desktop-cloud-mode-check shrink-0"
                      aria-hidden="true"
                    />
                  )}
                </Button>
              </div>
              {displayError && <FieldError>{displayError}</FieldError>}
              <div className="desktop-cloud-divider" role="separator" />
              <Button
                unstyled
                className="desktop-cloud-action"
                disabled={busy}
                onClick={() => {
                  close();
                  onOpenSettings();
                }}
              >
                <SlidersHorizontal
                  size={14}
                  strokeWidth={1.85}
                  className="desktop-cloud-action-icon"
                  aria-hidden="true"
                />
                <span className="desktop-cloud-action-label">云端设置</span>
                <ChevronRight
                  size={13}
                  strokeWidth={1.85}
                  className="desktop-cloud-action-chevron"
                  aria-hidden="true"
                />
              </Button>
            </>
          )}
        </div>
      )}
    />
  );
}
