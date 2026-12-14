import { useEffect, useRef, useState } from "react";
import { Pause, Play, Square } from "lucide-react";
import type {
  ExecutionControl,
  ExecutionReadScope,
} from "../../../../../packages/core/src/execution.js";
import { Tooltip } from "../../ui/Tooltip.js";
import {
  Button,
  Dialog,
  DialogBody,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  FieldError,
} from "../../components/ui/index.js";

type Thread = {
  id: string;
  revision: number;
  lifecycle: string;
  controlState?: string;
};
/** These are controls for one exact selected execution. A delegated Agent has
 * a distinct durable cancellation edge, never ordinary Thread controls. */
export function ExecutionControlActions({
  scope,
  thread,
  disabled,
  onControl,
  onNotice,
  stopLabel = "停止",
  compact = true,
}: {
  scope: ExecutionReadScope;
  thread: Thread;
  disabled: boolean;
  onControl(action: ExecutionControl["action"]): Promise<unknown>;
  onNotice?(message: string): void;
  stopLabel?: string;
  compact?: boolean;
}) {
  const [confirmation, setConfirmation] = useState(false);
  const [busy, setBusy] = useState(false),
    [notice, setNotice] = useState(""),
    [dialogError, setDialogError] = useState("");
  const [stopRequested, setStopRequested] = useState(false),
    [stopping, setStopping] = useState(false);
  const pending = useRef(false),
    alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const delegated = "runtime" in scope && !!scope.runtime.delegation;
  const paused = thread.controlState === "paused";
  const knownControl =
    !delegated && ["active", "paused"].includes(thread.controlState ?? "");
  const unavailable =
    disabled || busy || stopRequested || thread.lifecycle !== "open";
  async function submit(action: ExecutionControl["action"]) {
    if (pending.current || unavailable) return;
    pending.current = true;
    setBusy(true);
    setStopping(action.type.startsWith("cancel-"));
    setNotice("");
    setDialogError("");
    onNotice?.("");
    try {
      await onControl(action);
      if (alive.current) {
        setConfirmation(false);
        if (action.type.startsWith("cancel-")) setStopRequested(true);
      }
    } catch (cause) {
      if (alive.current) {
        const message =
          cause instanceof Error
            ? cause.message
            : "操作未确认，请核对最新状态。";
        setDialogError(message);
        if (onNotice) onNotice(message);
        else setNotice(message);
      }
    } finally {
      pending.current = false;
      if (alive.current) {
        setBusy(false);
        setStopping(false);
      }
    }
  }
  return (
    <span className="execution-control-actions">
      {knownControl && (
        <Tooltip label={paused ? "继续此执行" : "暂停此执行"}>
          <Button
            unstyled
            type="button"
            className="icon-button"
            aria-label={paused ? "继续此执行" : "暂停此执行"}
            disabled={
              unavailable ||
              !["active", "paused"].includes(thread.controlState ?? "")
            }
            onClick={() =>
              void submit({
                type: paused ? "resume-thread" : "pause-thread",
                threadId: thread.id,
                revision: thread.revision,
              })
            }
          >
            {paused ? <Play /> : <Pause />}
          </Button>
        </Tooltip>
      )}
      <Tooltip
        label={
          stopping
            ? "正在请求停止"
            : stopRequested
              ? "停止请求已发送"
              : delegated
                ? "停止子智能体"
                : compact
                  ? "停止当前执行"
                  : stopLabel
        }
      >
        <Button
          unstyled
          type="button"
          className={`${compact ? "icon-button " : ""}execution-stop-thread`}
          aria-label={delegated ? "停止子智能体" : stopLabel}
          disabled={unavailable}
          aria-busy={busy}
          onClick={() => {
            if (delegated) {
              setDialogError("");
              setConfirmation(true);
            } else {
              void submit({
                type: "cancel-thread",
                threadId: thread.id,
                revision: thread.revision,
              });
            }
          }}
        >
          <Square aria-hidden="true" />
          {!compact && <span>{stopLabel}</span>}
        </Button>
      </Tooltip>
      {(stopping || stopRequested) && (
        <span className="sr-only" role="status">
          {stopping ? "正在请求停止" : "停止请求已发送"}
        </span>
      )}
      {notice && (
        <span className="execution-control-notice" role="status">
          {notice}
        </span>
      )}
      {confirmation && (
        <DelegationCancellationConfirmation
          busy={busy}
          disabled={unavailable}
          error={dialogError}
          onClose={() => {
            if (!busy) {
              setDialogError("");
              setConfirmation(false);
            }
          }}
          onSubmit={() => submit({ type: "cancel-delegation" })}
        />
      )}
    </span>
  );
}

function DelegationCancellationConfirmation({
  busy,
  disabled,
  error,
  onClose,
  onSubmit,
}: {
  busy: boolean;
  disabled: boolean;
  error?: string;
  onClose(): void;
  onSubmit(): Promise<unknown>;
}) {
  return (
    <Dialog
      className="execution-control-dialog"
      aria-label="停止子智能体"
      busy={busy}
      onClose={onClose}
      size="sm"
    >
      <DialogHeader>
        <DialogTitle>停止子智能体</DialogTitle>
        <DialogClose aria-label="关闭" disabled={busy} onClick={onClose} />
      </DialogHeader>
      <DialogBody>
        <DialogDescription>
          停止此子智能体及其下属子智能体。已完成的操作会保留。
        </DialogDescription>
        {error && <FieldError>{error}</FieldError>}
      </DialogBody>
      <DialogFooter>
        <Button variant="secondary" disabled={busy} onClick={onClose}>
          取消
        </Button>
        <Button
          variant="destructive"
          disabled={disabled}
          onClick={() => void onSubmit()}
        >
          {busy ? "正在提交…" : "停止子智能体"}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
