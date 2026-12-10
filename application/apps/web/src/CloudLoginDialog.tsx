import { useEffect, useRef, useState } from "react";
import { Check, Cloud, Copy, ExternalLink } from "lucide-react";
import { BrandMark } from "./BrandMark.js";
import type { DesktopCloudState } from "./desktop.js";
import { writeDesktopCloudModeHint } from "./StartupButterflyStage.js";
import { clearStartupScopeHint } from "./startup-preload-hint.js";
import {
  Badge,
  Button,
  Dialog,
  DialogBody,
  DialogClose,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  FieldError,
  Input,
} from "./components/ui/index.js";

function friendlyError(cause: unknown, fallback: string): string {
  if (cause instanceof Error && cause.message) {
    if (cause.message.includes("No handler registered for 'cloud:")) {
      return "桌面端主进程尚未更新，请完全退出 Morphz（⌘Q）并重新打开后再试。";
    }
    return cause.message;
  }
  return fallback;
}

export function CloudLoginDialog({
  open,
  state,
  onClose,
}: {
  open: boolean;
  state: DesktopCloudState | null;
  onClose: () => void;
}) {
  const cloudBridge =
    typeof window !== "undefined" ? window.morphzDesktop?.cloud : undefined;
  const primaryButtonRef = useRef<HTMLButtonElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState("");
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [inviteCode, setInviteCode] = useState("");

  const hasSession = Boolean(state?.hasSession);
  const inviteRequired = hasSession && Boolean(state?.account?.inviteRequired);
  const loginFlow = state?.loginFlow ?? null;
  const displayError = actionError || state?.error || "";

  useEffect(() => {
    if (!open) {
      setActionError("");
      setCopiedUrl(false);
      setInviteCode("");
      return;
    }
    if (hasSession && !inviteRequired) {
      onClose();
    }
  }, [open, hasSession, inviteRequired, onClose]);

  async function runAction(
    action: () => Promise<unknown>,
    fallbackError: string,
  ) {
    setBusy(true);
    setActionError("");
    try {
      await action();
    } catch (cause) {
      setActionError(friendlyError(cause, fallbackError));
    } finally {
      setBusy(false);
    }
  }

  async function copyAuthorizeUrl(url: string) {
    setActionError("");
    try {
      if (!navigator.clipboard?.writeText) {
        throw new Error("clipboard unavailable");
      }
      await navigator.clipboard.writeText(url);
      setCopiedUrl(true);
    } catch {
      setActionError("无法复制授权链接，请使用「重新打开浏览器」。");
    }
  }

  return (
    <Dialog
      open={open}
      size="sm"
      aria-label="登录 Morphz"
      className="cloud-login-dialog"
      lightDismiss={!busy}
      busy={busy}
      initialFocus={loginFlow || inviteRequired ? closeButtonRef : primaryButtonRef}
      onClose={onClose}
    >
      <DialogHeader className="justify-between">
        <DialogTitle>登录</DialogTitle>
        <DialogClose
          ref={closeButtonRef}
          aria-label="关闭登录弹窗"
          disabled={busy}
          onClick={onClose}
        />
      </DialogHeader>

      {loginFlow ? (
        <DialogBody className="flex flex-col gap-3">
          <div className="cloud-login-brand">
            <div className="cloud-login-emblem" aria-hidden="true">
              <BrandMark />
            </div>
            <div>
              <h3 className="text-[15px] font-semibold leading-6 text-ink m-0">
                等待浏览器完成授权
              </h3>
              <p className="text-[12px] leading-5 text-muted-foreground m-0 mt-0.5">
                请在已打开的浏览器窗口中登录 GitHub 并确认授权。
              </p>
            </div>
          </div>

          {loginFlow.userCode && (
            <div className="cloud-login-code-box">
              <span className="text-[12px] text-muted-foreground">确认码</span>
              <code className="cloud-login-code">{loginFlow.userCode}</code>
            </div>
          )}

          {displayError && <FieldError>{displayError}</FieldError>}

          <div className="dialog-actions mt-1">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className="flex-1 justify-center"
              disabled={busy}
              onClick={() =>
                void runAction(async () => {
                  const openExternal = window.morphzDesktop?.openExternal;
                  if (!openExternal) {
                    throw new Error("当前环境不支持打开外部浏览器。");
                  }
                  await openExternal(loginFlow.authorizeUrl);
                }, "无法打开授权链接。")
              }
            >
              <ExternalLink size={14} aria-hidden="true" />
              重新打开浏览器
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => void copyAuthorizeUrl(loginFlow.authorizeUrl)}
            >
              {copiedUrl ? (
                <Check size={14} aria-hidden="true" />
              ) : (
                <Copy size={14} aria-hidden="true" />
              )}
              {copiedUrl ? "已复制" : "复制链接"}
            </Button>
          </div>
          <DialogFooter className="mt-1 pt-2 border-t border-border justify-end">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={busy || !cloudBridge}
              onClick={() =>
                void runAction(
                  () => cloudBridge!.cancelLogin(),
                  "取消登录失败。",
                )
              }
            >
              取消登录
            </Button>
          </DialogFooter>
        </DialogBody>
      ) : inviteRequired ? (
        <DialogBody className="flex flex-col gap-3">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[13px] font-medium text-ink">
              @{state?.account?.githubLogin}
            </span>
            <Badge variant="outline">待激活</Badge>
          </div>
          <p className="text-[12px] leading-5 text-muted-foreground m-0">
            请输入内测邀请码以激活当前云端账号，激活后将自动切换进入云端工作空间。
          </p>
          <form
            className="flex flex-col gap-3"
            onSubmit={(event) => {
              event.preventDefault();
              if (!cloudBridge || !inviteCode.trim()) return;
              void runAction(async () => {
                clearStartupScopeHint();
                writeDesktopCloudModeHint("cloud");
                await cloudBridge.redeemInvite(
                  inviteCode.trim(),
                  state?.activeAccountId ?? undefined,
                );
              }, "邀请码激活失败。");
            }}
          >
            <Field>
              内测邀请码
              <Input
                aria-label="内测邀请码"
                value={inviteCode}
                onChange={(event) => setInviteCode(event.target.value)}
                placeholder="MZ-XXXX-XXXX"
                disabled={busy}
                className="font-mono uppercase"
                autoFocus
              />
            </Field>
            {displayError && <FieldError>{displayError}</FieldError>}
            <DialogFooter>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={busy}
                onClick={onClose}
              >
                稍后再说
              </Button>
              <Button
                type="submit"
                variant="primary"
                size="sm"
                disabled={busy || !inviteCode.trim() || !cloudBridge}
              >
                {busy ? "激活中…" : "激活并进入云端"}
              </Button>
            </DialogFooter>
          </form>
        </DialogBody>
      ) : (
        <DialogBody className="flex flex-col gap-4">
          <div className="cloud-login-brand">
            <div className="cloud-login-emblem" aria-hidden="true">
              <BrandMark />
            </div>
            <div>
              <h3 className="text-[15px] font-semibold leading-6 text-ink m-0">
                登录 Morphz 云端
              </h3>
              <p className="text-[12px] leading-5 text-muted-foreground m-0 mt-0.5">
                多端同步你的对话与项目，本地数据与已配模型始终保留。
              </p>
            </div>
          </div>

          {displayError && <FieldError>{displayError}</FieldError>}

          <DialogFooter className="pt-1">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={busy}
              onClick={onClose}
            >
              取消
            </Button>
            <Button
              ref={primaryButtonRef}
              type="button"
              variant="primary"
              size="sm"
              disabled={busy || !cloudBridge}
              onClick={() =>
                void runAction(async () => {
                  clearStartupScopeHint();
                  writeDesktopCloudModeHint("cloud");
                  await cloudBridge!.startLogin();
                }, "未能发起云端登录。")
              }
            >
              <Cloud size={14} aria-hidden="true" />
              使用 GitHub 登录
            </Button>
          </DialogFooter>
        </DialogBody>
      )}
    </Dialog>
  );
}
