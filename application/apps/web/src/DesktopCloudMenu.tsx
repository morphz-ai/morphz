import { useState } from "react";
import { Check, ExternalLink, Monitor } from "lucide-react";
import { ComposerOptions } from "./ComposerOptions.js";
import type { DesktopCloudState } from "./desktop.js";
import {
  Badge,
  Button,
  FieldError,
  Separator,
} from "./components/ui/index.js";

function MinimalCloudIcon({
  size = 16,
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
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      data-icon="minimal-cloud"
      aria-hidden="true"
    >
      <path d="M7 18H17A3.6 3.6 0 0 0 17.5 11A5.25 5.25 0 0 0 7.5 10A4.1 4.1 0 0 0 7 18Z" />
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
        ? "云端工作空间（点击切换或管理）"
        : hasSession
          ? "本机工作空间（点击切换云端）"
          : "云端工作空间";

  const triggerIcon =
    hasSession && !isCloudMode && !inviteRequired ? (
      <Monitor size={16} strokeWidth={1.75} aria-hidden="true" />
    ) : (
      <MinimalCloudIcon size={16} />
    );

  return (
    <ComposerOptions
      label={triggerLabel}
      triggerTitle={triggerLabel}
      menuLabel="云端工作空间菜单"
      below
      triggerClassName="icon-button desktop-cloud-trigger"
      triggerIcon={triggerIcon}
      menuClassName="desktop-cloud-menu"
      options={[]}
      onOpenChange={(open) => {
        if (!open) setActionError("");
      }}
      content={(close) => (
        <div className="desktop-cloud-panel space-y-2.5 text-xs">
          {!hasSession && !state?.loginFlow ? (
            <>
              <div className="space-y-1">
                <div className="font-medium text-foreground">Morphz 云端</div>
                <p className="leading-relaxed text-muted-foreground">
                  登录云端工作空间，在网页和手机随时接续对话。本机数据始终保留，随时可切回。
                </p>
              </div>
              {displayError && <FieldError>{displayError}</FieldError>}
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
                <MinimalCloudIcon size={14} />
                使用 GitHub 登录
              </Button>
              <Separator className="my-2" />
              <Button
                variant="ghost"
                size="xs"
                className="w-full justify-center text-muted-foreground"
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
              <div className="space-y-1">
                <div className="font-medium text-foreground">正在登录云端</div>
                <p className="leading-relaxed text-muted-foreground">
                  请在打开的浏览器窗口中完成 GitHub 授权。
                </p>
                {state.loginFlow.userCode && (
                  <div className="pt-0.5 text-muted-foreground">
                    确认码：
                    <code className="ml-1 rounded bg-muted px-1.5 py-0.5 font-mono text-foreground">
                      {state.loginFlow.userCode}
                    </code>
                  </div>
                )}
              </div>
              {displayError && <FieldError>{displayError}</FieldError>}
              <div className="flex flex-wrap items-center gap-2 pt-0.5">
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
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium text-foreground truncate">
                  @{state?.account?.githubLogin}
                </span>
                <Badge variant="outline">待激活</Badge>
              </div>
              <p className="leading-relaxed text-muted-foreground">
                当前账号需要填写内测邀请码后才可使用云端工作空间。
              </p>
              {displayError && <FieldError>{displayError}</FieldError>}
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
            </>
          ) : (
            <>
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium text-foreground truncate">
                  @{state?.account?.githubLogin ?? "已登录"}
                </span>
                <span className="text-[11px] text-muted-foreground truncate">
                  {workspaceHost}
                </span>
              </div>
              <div
                className="desktop-cloud-modes"
                role="radiogroup"
                aria-label="工作空间模式"
              >
                <button
                  type="button"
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
                      await cloudBridge.switchMode("cloud");
                      close();
                    }, "切换到云端工作空间失败。");
                  }}
                >
                  <MinimalCloudIcon size={15} className="shrink-0" />
                  <span className="desktop-cloud-mode-copy">
                    <strong>云端工作空间</strong>
                    <small>{workspaceHost} · 多端同步</small>
                  </span>
                  {isCloudMode && (
                    <Check
                      size={14}
                      className="desktop-cloud-mode-check shrink-0"
                      aria-hidden="true"
                    />
                  )}
                </button>
                <button
                  type="button"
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
                      await cloudBridge.switchMode("local");
                      close();
                    }, "切换到本机工作空间失败。");
                  }}
                >
                  <Monitor
                    size={15}
                    strokeWidth={1.75}
                    className="shrink-0"
                    aria-hidden="true"
                  />
                  <span className="desktop-cloud-mode-copy">
                    <strong>本机工作空间</strong>
                    <small>仅保存在当前电脑</small>
                  </span>
                  {!isCloudMode && (
                    <Check
                      size={14}
                      className="desktop-cloud-mode-check shrink-0"
                      aria-hidden="true"
                    />
                  )}
                </button>
              </div>
              {displayError && <FieldError>{displayError}</FieldError>}
              <Separator className="my-2" />
              <Button
                variant="secondary"
                size="sm"
                className="w-full justify-center"
                disabled={busy}
                onClick={() => {
                  close();
                  onOpenSettings();
                }}
              >
                管理云端与执行节点
              </Button>
            </>
          )}
        </div>
      )}
    />
  );
}
