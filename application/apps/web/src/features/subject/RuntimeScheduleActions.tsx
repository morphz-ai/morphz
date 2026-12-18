import { useId, useRef, useState } from "react";
import {
  CalendarClock,
  ChevronDown,
  Pause,
  Play,
  Square,
} from "lucide-react";
import type { ScheduleReference } from "../../../../../packages/core/src/object-reference.js";
import type { ScheduleControl } from "../../../../../packages/core/src/schedule-control.js";
import type { WorkspaceClient } from "../../client.js";
import { applicationCall } from "../../application-transport.js";
import { ComposerOptions } from "../../ComposerOptions.js";
import {
  Button,
  Dialog,
  DialogClose,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  FieldError,
  FieldGroup,
  Input,
  Select,
} from "../../components/ui/index.js";

const intervalUnits = [
  { value: "1", label: "秒", seconds: 1 },
  { value: "60", label: "分钟", seconds: 60 },
  { value: "3600", label: "小时", seconds: 3600 },
  { value: "86400", label: "天", seconds: 86400 },
  { value: "604800", label: "周", seconds: 604800 },
] as const;

function splitScheduleInterval(seconds: number | null | undefined) {
  if (!seconds || !Number.isSafeInteger(seconds) || seconds <= 0) {
    return { count: "", unit: "60" };
  }
  for (const unit of [...intervalUnits].reverse()) {
    if (seconds % unit.seconds === 0) {
      return { count: String(seconds / unit.seconds), unit: unit.value };
    }
  }
  return { count: String(seconds), unit: "1" };
}

function combineScheduleInterval(countText: string, unitValue: string) {
  const trimmed = countText.trim();
  if (!trimmed) return null;
  const count = Number(trimmed);
  const multiplier = Number(unitValue);
  if (
    !Number.isSafeInteger(count) ||
    count <= 0 ||
    !Number.isSafeInteger(multiplier) ||
    multiplier <= 0
  ) {
    return "invalid" as const;
  }
  const total = count * multiplier;
  return Number.isSafeInteger(total) && total > 0 ? total : ("invalid" as const);
}

type Schedule = ScheduleReference;
export function RuntimeScheduleActions({
  row,
  client,
  disabled,
  onUpdated,
}: {
  onUpdated?: () => void;
  row: Schedule;
  client: WorkspaceClient;
  disabled: boolean;
}) {
  const [editing, setEditing] = useState<{
    row: Schedule;
    cancel: boolean;
  } | null>(null);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const pending = useRef(false),
    identity = useRef(client.boot!.csrfToken);
  identity.current = client.boot!.csrfToken;
  const unavailable =
    disabled || busy || !["queued", "paused"].includes(row.status);
  async function control(
    selected: Schedule,
    action: ScheduleControl["action"],
    timing?: { notBefore: string; intervalSeconds: number | null },
  ) {
    if (pending.current || unavailable) return;
    const origin = client.boot!.csrfToken;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      await applicationCall(
        "schedule.control",
        {
          scope: {
            projectId: selected.projectId,
            conversationId: selected.conversationId,
            inputId: selected.inputId,
            threadId: selected.threadId,
            artifactId: null,
          },
          scheduleId: selected.scheduleId,
          revision: selected.revision,
          action,
          ...timing,
        },
        { identityGeneration: origin, signal: AbortSignal.timeout(12000) },
      );
      if (identity.current === origin) {
        setEditing(null);
        onUpdated?.();
      }
      void client.refreshView();
    } catch (cause) {
      if (identity.current === origin)
        setError(
          cause instanceof Error
            ? cause.message
            : "操作未确认，请核对定时任务状态。",
        );
    } finally {
      pending.current = false;
      if (identity.current === origin) setBusy(false);
    }
  }
  return (
    <span className="runtime-schedule-actions">
      <ComposerOptions
        label="调整定时任务"
        menuLabel="定时任务操作"
        triggerDisabled={unavailable}
        options={[
          {
            label: row.status === "paused" ? "继续定时任务" : "暂停定时任务",
            icon: row.status === "paused" ? <Play /> : <Pause />,
            onSelect: () =>
              void control(row, row.status === "paused" ? "resume" : "pause"),
          },
          {
            label: "调整时间…",
            icon: <CalendarClock />,
            onSelect: () => setEditing({ row: { ...row }, cancel: false }),
          },
          {
            label: "取消安排…",
            icon: <Square />,
            destructive: true,
            onSelect: () => setEditing({ row: { ...row }, cancel: true }),
          },
        ]}
      />
      {error && (
        <span className="execution-control-notice" role="alert">
          {error}
        </span>
      )}
      {editing && (
        <ScheduleEditor
          row={editing.row}
          cancel={editing.cancel}
          disabled={unavailable}
          busy={busy}
          error={error}
          onClose={() => {
            if (!busy) setEditing(null);
          }}
          onSave={(timing) =>
            control(
              editing.row,
              editing.cancel ? "cancel" : "reschedule",
              timing,
            )
          }
        />
      )}
    </span>
  );
}

function ScheduleEditor({
  row,
  cancel,
  disabled,
  busy,
  error,
  onClose,
  onSave,
}: {
  row: Schedule;
  cancel: boolean;
  disabled: boolean;
  busy: boolean;
  error: string;
  onClose(): void;
  onSave(timing?: {
    notBefore: string;
    intervalSeconds: number | null;
  }): Promise<void>;
}) {
  const date = new Date(row.notBefore ?? Date.now());
  const [time, setTime] = useState(
    new Date(date.getTime() - date.getTimezoneOffset() * 60000)
      .toISOString()
      .slice(0, 19),
  );
  const initialInterval = splitScheduleInterval(row.intervalSeconds);
  const [intervalCount, setIntervalCount] = useState(initialInterval.count);
  const [intervalUnit, setIntervalUnit] = useState(initialInterval.unit);
  const formId = useId();
  const intervalLabelId = useId();
  const resolvedInterval = combineScheduleInterval(intervalCount, intervalUnit);
  const valid =
    Number.isFinite(Date.parse(time)) && resolvedInterval !== "invalid";
  const submitSchedule = () =>
    void onSave(
      cancel || resolvedInterval === "invalid"
        ? undefined
        : {
            notBefore: new Date(time).toISOString(),
            intervalSeconds: resolvedInterval,
          },
    );
  return (
    <Dialog
      className="execution-control-dialog"
      aria-label={cancel ? "取消安排" : "调整定时任务"}
      busy={busy}
      onClose={onClose}
      size={cancel ? "sm" : "md"}
    >
      <DialogHeader>
        <DialogTitle>{cancel ? "取消安排" : "调整时间"}</DialogTitle>
        <DialogClose aria-label="关闭" disabled={busy} onClick={onClose} />
      </DialogHeader>
      <details className="execution-control-intent">
        <summary>
          <span>{row.intent}</span>
          <ChevronDown aria-hidden="true" />
        </summary>
        <p>{row.intent}</p>
      </details>
      {cancel ? (
        <p className="text-xs text-muted-foreground">
          取消这条安排。已执行的操作会保留。
        </p>
      ) : (
        <form
          id={formId}
          className="execution-control-fields"
          onSubmit={(event) => {
            event.preventDefault();
            if (!disabled && valid) submitSchedule();
          }}
        >
          <Field>
            执行时间
            <Input
              type="datetime-local"
              step="1"
              aria-label="执行时间"
              value={time}
              onChange={(event) => setTime(event.target.value)}
              disabled={busy}
            />
          </Field>
          <FieldGroup aria-labelledby={intervalLabelId}>
            <span id={intervalLabelId}>重复间隔（留空为单次）</span>
            <div className="schedule-interval-row flex items-center gap-2">
              <Input
                type="number"
                min="1"
                step="1"
                aria-label="重复间隔数值"
                placeholder="单次"
                value={intervalCount}
                onChange={(event) => setIntervalCount(event.target.value)}
                disabled={busy}
              />
              <Select
                aria-label="重复间隔单位"
                value={intervalUnit}
                onChange={(event) => setIntervalUnit(event.target.value)}
                disabled={busy}
              >
                {intervalUnits.map((item) => (
                  <option key={item.value} value={item.value}>
                    {item.label}
                  </option>
                ))}
              </Select>
            </div>
          </FieldGroup>
        </form>
      )}
      {error && <FieldError>{error}</FieldError>}
      <DialogFooter>
        <Button variant="secondary" disabled={busy} onClick={onClose}>
          返回
        </Button>
        <Button
          type={cancel ? "button" : "submit"}
          form={cancel ? undefined : formId}
          variant={cancel ? "destructive" : "primary"}
          disabled={disabled || (!cancel && !valid)}
          onClick={cancel ? submitSchedule : undefined}
        >
          {busy ? "正在提交…" : cancel ? "取消安排" : "保存"}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
