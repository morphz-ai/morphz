import { useEffect, useState } from "react";
import {
  Cloud,
  ExternalLink,
  FolderOpen,
  Laptop,
  LogOut,
  RefreshCw,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import type {
  DesktopCloudState,
  DesktopEdgeLocalLease,
  DesktopEdgeStateKind,
} from "./desktop.js";
import {
  Badge,
  Button,
  Input,
  Separator,
  Switch,
} from "./components/ui/index.js";

const edgeStatusLabel: Record<DesktopEdgeStateKind, string> = {
  off: "未启用",
  paired_stopped: "已配对，未运行",
  managed_online: "桌面端托管在线",
  attached_external: "已接入本机 CLI / 后台服务",
  pairing: "正在配对…",
  downloading: "正在下载本机执行组件…",
  error: "节点状态异常",
};

function errorMessage(cause: unknown, fallback: string) {
  if (cause instanceof Error && cause.message) {
    if (cause.message.includes("No handler registered for 'cloud:")) {
      return "桌面端主进程尚未更新，请完全退出 Morphz（⌘Q）并重新打开后再试。";
    }
    return cause.message;
  }
  return fallback;
}

function workspaceDisplayHost(origin?: string) {
  if (!origin) return "morphz.ai";
  try {
    return new URL(origin).host || "morphz.ai";
  } catch {
    return "morphz.ai";
  }
}

export function CloudWorkspaceSettings({
  onBusy,
}: {
  onBusy?: (busy: boolean) => void;
}) {
  const cloudBridge = window.morphzDesktop?.cloud;
  const [state, setState] = useState<DesktopCloudState | null>(null);
  const [inviteCode, setInviteCode] = useState("");
  const [leases, setLeases] = useState<DesktopEdgeLocalLease[] | null>(null);
  const [leasesLoaded, setLeasesLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirmRevoke, setConfirmRevoke] = useState(false);
  const [actionError, setActionError] = useState("");

  useEffect(() => {
    onBusy?.(busy);
  }, [busy, onBusy]);

  useEffect(() => () => onBusy?.(false), [onBusy]);

  useEffect(() => {
    if (!cloudBridge) return;
    let active = true;
    void cloudBridge
      .state()
      .then((initial) => {
        if (active) setState(initial);
      })
      .catch((cause) => {
        if (active) {
          setActionError(errorMessage(cause, "未能读取云端工作空间状态。"));
        }
      });
    const unsubscribe = cloudBridge.onState((next) => {
      if (active) setState(next);
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [cloudBridge]);

  if (!cloudBridge) {
    return (
      <section aria-label="云端账号设置面板">
        <header>
          <h2>云端账号</h2>
        </header>
        <p className="settings-note">当前仅支持在桌面端应用中配置云端账号。</p>
      </section>
    );
  }

  async function runAction(action: () => Promise<unknown>, fallbackError: string) {
    setBusy(true);
    setActionError("");
    try {
      await action();
    } catch (cause) {
      setActionError(errorMessage(cause, fallbackError));
    } finally {
      setBusy(false);
    }
  }

  async function loadLeases() {
    if (!cloudBridge) return;
    await runAction(async () => {
      const next = await cloudBridge.listEdgeLocalLeases();
      setLeases(next);
      setLeasesLoaded(true);
    }, "未能读取本机临时能力授权列表。");
  }

  const displayError = actionError || state?.error || "";
  const isCloudMode = state?.mode === "cloud";
  const workspaceHost = workspaceDisplayHost(state?.workspaceOrigin);
  const account = state?.account;
  const edge = state?.edge;

  return (
    <section aria-label="云端账号设置面板">
      <header className="flex items-center justify-between gap-2">
        <h2>云端账号</h2>
        {state && (
          <Badge variant={isCloudMode ? "accent" : "outline"}>
            {isCloudMode ? (
              <>
                <Cloud size={12} className="mr-1" aria-hidden="true" />
                云端 · {workspaceHost}
              </>
            ) : (
              <>
                <Laptop size={12} className="mr-1" aria-hidden="true" />
                本机工作空间
              </>
            )}
          </Badge>
        )}
      </header>

      <p className="settings-note">
        桌面端始终保留全部原生功能（截屏、语音、内嵌浏览器与本机文件打开）。切换到云端时直接通过
        API 连接个人工作空间，并优先使用当前电脑作为默认执行节点。
      </p>

      {displayError && (
        <p
          className="mt-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
          role="alert"
        >
          {displayError}
        </p>
      )}

      <Separator className="my-3" />

      <h3 className="settings-subheading">工作空间模式与账号</h3>

      {!state?.hasSession ? (
        <div className="mt-2 space-y-2.5">
          {state?.loginFlow ? (
            <div className="rounded-lg border border-border bg-muted/40 p-3 text-xs space-y-2">
              <div className="font-medium text-foreground">
                请在浏览器中完成 GitHub 授权登录
              </div>
              {state.loginFlow.userCode && (
                <div className="text-muted-foreground">
                  授权确认码：
                  <code className="ml-1 rounded bg-background px-1.5 py-0.5 font-mono text-foreground">
                    {state.loginFlow.userCode}
                  </code>
                </div>
              )}
              <div className="flex flex-wrap gap-2 pt-1">
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={busy}
                  onClick={() =>
                    void runAction(
                      () => window.morphzDesktop!.openExternal!(state.loginFlow!.authorizeUrl),
                      "无法打开授权链接。",
                    )
                  }
                >
                  <ExternalLink size={14} className="mr-1.5" aria-hidden="true" />
                  重新打开浏览器
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() =>
                    void runAction(
                      () => cloudBridge.cancelLogin(),
                      "取消登录失败。",
                    )
                  }
                >
                  取消登录
                </Button>
              </div>
            </div>
          ) : (
            <div className="settings-row">
              <span>
                个人云端账号
                <small>登录后可随时在「本机」与「{workspaceHost}」之间切换。</small>
              </span>
              <Button
                variant="default"
                size="sm"
                disabled={busy}
                onClick={() =>
                  void runAction(
                    () => cloudBridge.startLogin(),
                    "未能发起云端登录。",
                  )
                }
              >
                <Cloud size={14} className="mr-1.5" aria-hidden="true" />
                使用 GitHub 登录云端
              </Button>
            </div>
          )}
        </div>
      ) : account?.inviteRequired ? (
        <div className="mt-2 space-y-3 rounded-lg border border-border bg-muted/30 p-3">
          <div className="text-xs text-muted-foreground">
            已登录为 <strong className="text-foreground">@{account.githubLogin}</strong>
            ，请输入内测邀请码以激活个人云端工作空间。
          </div>
          <form
            className="flex flex-wrap items-center gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              void runAction(async () => {
                await cloudBridge.redeemInvite(inviteCode);
                setInviteCode("");
              }, "邀请码激活失败，请检查后重试。");
            }}
          >
            <Input
              aria-label="内测邀请码"
              value={inviteCode}
              onChange={(event) => setInviteCode(event.target.value)}
              placeholder="MZ-XXXX-XXXX"
              disabled={busy}
              className="max-w-[220px] font-mono uppercase"
            />
            <Button
              type="submit"
              size="sm"
              disabled={busy || !inviteCode.trim()}
            >
              激活工作空间
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() =>
                void runAction(() => cloudBridge.logout(), "退出云端账号失败。")
              }
            >
              <LogOut size={14} className="mr-1" aria-hidden="true" />
              退出云端账号
            </Button>
          </form>
        </div>
      ) : (
        <div className="mt-2 space-y-2">
          <div className="settings-row">
            <span>
              当前云端账号
              <small>
                {account
                  ? `@${account.githubLogin}（工作空间 ${account.workspaceAgentId}）`
                  : state.workspaceOrigin}
              </small>
            </span>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() =>
                  void runAction(
                    () => cloudBridge.refreshState(),
                    "刷新云端状态失败。",
                  )
                }
              >
                <RefreshCw size={14} className="mr-1" aria-hidden="true" />
                刷新
              </Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() =>
                  void runAction(
                    () => cloudBridge.logout(),
                    "退出云端账号失败。",
                  )
                }
              >
                <LogOut size={14} className="mr-1" aria-hidden="true" />
                退出云端账号
              </Button>
            </div>
          </div>

          <div className="settings-row">
            <span>
              工作空间切换
              <small>
                {state.lockedToArgs
                  ? "当前通过命令行参数锁定了启动地址，不可切换模式。"
                  : isCloudMode
                    ? "当前正连接个人云端工作空间，可随时切回本机 SQLite。"
                    : "当前使用本机工作空间；切换到云端不会丢失本机数据。"}
              </small>
            </span>
            <Button
              size="sm"
              variant={isCloudMode ? "secondary" : "default"}
              disabled={busy || state.lockedToArgs}
              onClick={() =>
                void runAction(
                  () => cloudBridge.switchMode(isCloudMode ? "local" : "cloud"),
                  "切换工作空间模式失败。",
                )
              }
            >
              {isCloudMode ? "切换回本机工作空间" : "切换到云端工作空间"}
            </Button>
          </div>
        </div>
      )}

      {state?.hasSession && !account?.inviteRequired && edge && (
        <>
          <Separator className="my-3" />
          <h3 className="settings-subheading">本机执行节点（morphz-edge）</h3>

          <div className="settings-row">
            <span>
              自动连接当前电脑
              <small>
                状态：{edgeStatusLabel[edge.state]}
                {edge.nodeId ? ` · 节点 ${edge.nodeId}` : ""}
              </small>
            </span>
            <Switch
              aria-label="自动连接当前电脑"
              checked={edge.enabled}
              disabled={busy}
              onChange={(event) =>
                void runAction(
                  () => cloudBridge.setEdgeEnabled(event.target.checked),
                  "更新本机执行节点开关失败。",
                )
              }
            />
          </div>

          {edge.state === "attached_external" && (
            <div className="mt-2 rounded-lg border border-border bg-muted/40 p-3 text-xs space-y-2">
              <div className="text-foreground">
                检测到已有 <strong>{edge.holderOwner || "cli"}</strong> 进程正在托管此节点
                {edge.holderPid ? `（PID ${edge.holderPid}）` : ""}
                ，桌面端已自动复用同一节点凭据，不会重复配对授权。
              </div>
              {edge.holderWorkspace && (
                <div className="text-muted-foreground break-all">
                  外部进程工作目录：{edge.holderWorkspace}
                </div>
              )}
              <div className="flex flex-wrap items-center gap-2 pt-1">
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={busy}
                  onClick={() =>
                    void runAction(
                      () => cloudBridge.takeOverEdge(),
                      "接管本机执行节点失败。",
                    )
                  }
                >
                  由桌面端接管
                </Button>
                <span className="text-muted-foreground">
                  优雅停止原进程并沿用同一份凭据启动桌面端托管。
                </span>
              </div>
            </div>
          )}

          {edge.error && (
            <p className="mt-2 text-xs text-destructive" role="alert">
              {edge.error}
            </p>
          )}

          <div className="settings-row">
            <span>
              默认工作目录
              <small className="break-all">{edge.workspaceDir}</small>
            </span>
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() =>
                void runAction(
                  () => cloudBridge.chooseEdgeWorkspace(),
                  "更改本机工作目录失败。",
                )
              }
            >
              <FolderOpen size={14} className="mr-1.5" aria-hidden="true" />
              更改目录
            </Button>
          </div>

          <div className="settings-row">
            <span>
              锁定工作目录沙箱
              <small>
                开启后将传参 --lock-workspace，强制仅允许读写工作目录内文件。
              </small>
            </span>
            <Switch
              aria-label="锁定工作目录沙箱"
              checked={edge.lockWorkspace}
              disabled={busy}
              onChange={(event) =>
                void runAction(
                  () => cloudBridge.setEdgeLockWorkspace(event.target.checked),
                  "更新工作目录锁定设置失败。",
                )
              }
            />
          </div>

          {edge.nodeId && (
            <div className="settings-row">
              <span>
                设备绑定管理
                <small>解绑将吊销当前设备节点凭证并清理本机托管配置。</small>
              </span>
              {!confirmRevoke ? (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => setConfirmRevoke(true)}
                >
                  <Trash2 size={14} className="mr-1" aria-hidden="true" />
                  解绑此设备节点
                </Button>
              ) : (
                <div className="flex items-center gap-2">
                  <Button
                    size="sm"
                    variant="destructive"
                    disabled={busy}
                    onClick={() =>
                      void runAction(async () => {
                        await cloudBridge.revokeEdgeNode();
                        setConfirmRevoke(false);
                        setLeases(null);
                        setLeasesLoaded(false);
                      }, "解绑执行节点失败。")
                    }
                  >
                    确认解绑
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => setConfirmRevoke(false)}
                  >
                    取消
                  </Button>
                </div>
              )}
            </div>
          )}

          <Separator className="my-3" />
          <div className="flex items-center justify-between gap-2">
            <h3 className="settings-subheading">本机临时能力授权</h3>
            <Button
              size="sm"
              variant="ghost"
              disabled={busy || !edge.credentialPath}
              onClick={() => void loadLeases()}
            >
              <ShieldCheck size={14} className="mr-1" aria-hidden="true" />
              {leasesLoaded ? "刷新列表" : "查看授权记录"}
            </Button>
          </div>
          {!leasesLoaded ? (
            <p className="settings-note">
              所有云端发起的本机目录或工具能力授权均集中由本机 morphz-edge 签发与管控。
            </p>
          ) : !leases?.length ? (
            <p className="settings-note">暂无活跃的本机临时授权。</p>
          ) : (
            <ul className="mt-2 space-y-2">
              {leases.map((lease) => (
                <li
                  key={lease.id}
                  className="flex items-center justify-between gap-2 rounded-md border border-border px-3 py-2 text-xs"
                >
                  <div className="min-w-0">
                    <div className="font-medium text-foreground truncate">
                      {lease.capabilities.join(", ") || lease.capability} ·{" "}
                      {lease.scope_id}
                    </div>
                    <div className="text-muted-foreground">
                      到期：{new Date(lease.expires_at).toLocaleString()}
                      {lease.revoked_at ? "（已撤销）" : ""}
                    </div>
                  </div>
                  {!lease.revoked_at && (
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={busy}
                      onClick={() =>
                        void runAction(async () => {
                          const updated = await cloudBridge.revokeEdgeLocalLease(
                            lease.id,
                          );
                          setLeases(updated);
                        }, "撤销本机临时授权失败。")
                      }
                    >
                      撤销
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </section>
  );
}
