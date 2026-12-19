import { useEffect, useId, useRef, useState } from "react";
import { observeSupplementAttention } from "./supplement-attention.js";
import {
  ArrowLeft,
  ChevronRight,
  Copy,
  History,
  LoaderCircle,
  MessageSquarePlus,
  Pause,
  Pencil,
  Play,
  Trash2,
} from "lucide-react";
import type { ExecutionActivity } from "../../../packages/core/src/conversation.js";
import type { InputContinuation } from "../../../packages/core/src/continuation.js";
import type { ExecutionReadScope } from "../../../packages/core/src/execution.js";
import type { ObjectiveControl } from "../../../packages/core/src/objective-control.js";
import type { WorkspaceClient } from "./client.js";
import { applicationCall } from "./application-transport.js";
import { copyText } from "./clipboard-text.js";
import { WORKSPACE_TOAST_DURATION_MS } from "./WorkspaceNotice.js";
import { ComposerOptions } from "./ComposerOptions.js";
import {
  executionActivityScope,
  executionActivityStatus,
  executionActivityThreadAvailable,
} from "./execution-activity.js";
import { ExecutionStatusIcon } from "./ExecutionStatusIcon.js";
import { objectiveDetailStatus } from "./subject-sidebar-model.js";
import { Tooltip } from "./ui/Tooltip.js";
import type { QuestionObjective } from "./UserInputDialogHost.js";
import {
  Button,
  Dialog,
  DialogClose,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  FieldError,
  Textarea,
} from "./components/ui/index.js";
import { t, useLocale } from "./i18n/index.js";

type Goal = NonNullable<ExecutionActivity["objectives"]>[number];
type Thread = ExecutionActivity["threads"][number];
type View = "reading" | "edit" | "records" | "delete";

export function SubjectObjectiveDialog({
  goal: head,
  threads,
  client,
  fresh,
  statusFresh = fresh,
  onClose,
  onSelect,
  onSupplement,
  onReplyObjective,
}: {
  goal: Goal;
  threads: Thread[];
  client: WorkspaceClient;
  fresh: boolean;
  /** Display freshness never relaxes the independent action guard. */
  statusFresh?: boolean;
  onClose(): void;
  onSelect(scope: ExecutionReadScope): void;
  onSupplement?: (target: InputContinuation) => Promise<void>;
  onReply?: (thread: Thread) => void;
  onReplyObjective?: (goal: QuestionObjective, threads: Thread[]) => void;
}) {
  useLocale();
  const dialog = useRef<HTMLDialogElement>(null),
    body = useRef<HTMLDivElement>(null),
    editor = useRef<HTMLTextAreaElement>(null),
    cancel = useRef<HTMLButtonElement>(null),
    more = useRef<HTMLButtonElement>(null),
    previousView = useRef<View>("reading"),
    pending = useRef(false),
    controlReadVersion = useRef(0),
    alive = useRef(true);
  const titleId = useId(),
    descriptionId = useId();
  const [view, setView] = useState<View>("reading");
  const [loadedBody, setLoadedBody] = useState<{
    key: string;
    title: string;
    revision: number;
    updatedAt: string;
  } | null>(null);
  const bodyKey = JSON.stringify([
    client.boot?.centerId,
    client.boot?.principalId,
    head.id,
    head.projectId,
    head.conversationId,
    head.revision,
  ]);
  const goal =
    loadedBody?.key === bodyKey
      ? { ...head, ...loadedBody, bodyLoaded: true }
      : head;
  const bodyReady = goal.bodyLoaded !== false;
  const [bodyError, setBodyError] = useState("");
  const [selected, setSelected] = useState(goal);
  useEffect(() => {
    if (head.bodyLoaded !== false) return;
    const abort = new AbortController();
    let current = true;
    setBodyError("");
    void applicationCall(
      "objective.read",
      {
        objectiveId: head.id,
        projectId: head.projectId,
        conversationId: head.conversationId,
      },
      { signal: abort.signal },
    )
      .then((value) => {
        const result = value as {
          id: string;
          title: string;
          revision: number;
          updatedAt: string;
        };
        if (
          current &&
          result.id === head.id &&
          typeof result.title === "string" &&
          Number.isSafeInteger(result.revision)
        )
          setLoadedBody({
            key: bodyKey,
            title: result.title,
            revision: result.revision,
            updatedAt: result.updatedAt,
          });
      })
      .catch((cause) => {
        if (current)
          setBodyError(
            cause instanceof Error
              ? cause.message
              : t("common_a.objectiveDialog.loadError"),
          );
      });
    return () => {
      current = false;
      abort.abort();
    };
  }, [bodyKey, head.bodyLoaded, head.id, head.projectId, head.conversationId]);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState<
    ObjectiveControl["action"] | "supplement" | ""
  >("");
  const [error, setError] = useState("");
  const [feedback, setFeedback] = useState("");
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  useEffect(() => {
    const element = dialog.current;
    if (!element || view !== "reading" || busy) return;
    let backdropTouch: number | undefined;
    const outside = (touch: Touch) => {
      const bounds = element.getBoundingClientRect();
      return (
        touch.clientX < bounds.left ||
        touch.clientX > bounds.right ||
        touch.clientY < bounds.top ||
        touch.clientY > bounds.bottom
      );
    };
    const start = (event: TouchEvent) => {
      backdropTouch = undefined;
      if (event.target !== element || event.touches.length !== 1) return;
      const touch = event.touches[0]!;
      if (outside(touch)) {
        // Native light-dismiss can close the dialog before this touch's
        // compatibility mouse events. Cancel only those synthesized events,
        // so the same tap cannot activate the work surface underneath.
        event.preventDefault();
        backdropTouch = touch.identifier;
      }
    };
    const cancel = () => {
      backdropTouch = undefined;
    };
    const end = (event: TouchEvent) => {
      const identifier = backdropTouch;
      cancel();
      const touch = Array.from(event.changedTouches).find(
        (point) => point.identifier === identifier,
      );
      if (
        touch &&
        event.touches.length === 0 &&
        outside(touch) &&
        element.open &&
        !pending.current
      ) {
        // Newer engines light-dismiss on click, which start() suppressed.
        // Finish only this unmoved, single-finger backdrop tap through the
        // native cancel/close path. Earlier pointerup-based engines may have
        // closed already; never close twice or replay a compatibility click.
        element.requestClose();
      }
    };
    element.addEventListener("touchstart", start, { passive: false });
    element.addEventListener("touchmove", cancel, { passive: true });
    element.addEventListener("touchcancel", cancel, { passive: true });
    element.addEventListener("touchend", end, { passive: true });
    return () => {
      element.removeEventListener("touchstart", start);
      element.removeEventListener("touchmove", cancel);
      element.removeEventListener("touchcancel", cancel);
      element.removeEventListener("touchend", end);
    };
  }, [view, busy]);
  useEffect(() => {
    if (view === "edit") editor.current?.focus();
    else if (view === "delete") cancel.current?.focus();
    else if (view === "records") body.current?.focus();
    else if (previousView.current !== "reading") more.current?.focus();
    previousView.current = view;
  }, [view]);
  useEffect(() => {
    if (!feedback) return;
    const timer = window.setTimeout(
      () => setFeedback(""),
      WORKSPACE_TOAST_DURATION_MS,
    );
    return () => window.clearTimeout(timer);
  }, [feedback]);
  const disabled =
    !!busy ||
    !fresh ||
    !client.online ||
    !goal.controlAllowed ||
    !goal.revision;
  const editable = ["active", "paused", "blocked"].includes(goal.status);
  const resumable = ["paused", "blocked"].includes(goal.status);
  // Use the existing, authorized Runtime continuation fence. A related child
  // or a guessed generation must never become a goal's input destination.
  const targets = threads.flatMap((thread) => {
    const target = thread.continuation;
    return thread.sessionId === goal.sessionId &&
      thread.projectId === goal.projectId &&
      thread.conversationId === goal.conversationId &&
      goal.threadIds.includes(thread.id) &&
      target?.mode === "supplement" &&
      target.objective?.id === goal.id &&
      target.objective.generation === goal.generation
      ? [target]
      : [];
  });
  const target = targets.length === 1 ? targets[0] : undefined;
  const supplementDisabled =
    disabled ||
    goal.status !== "active" ||
    (!(goal.pendingUserInput && onReplyObjective) &&
      (!target || !onSupplement));
  const unavailable =
    !fresh || !client.online
      ? t("common_a.objectiveDialog.unavailableReconnect")
      : !goal.controlAllowed
        ? t("common_a.objectiveDialog.unavailableReadOnly")
        : "";
  function changeView(next: View) {
    controlReadVersion.current++;
    setError("");
    setFeedback("");
    if (next === "edit" || next === "delete") {
      setSelected({ ...goal });
      setText(goal.title);
    }
    setView(next);
  }
  async function control(action: ObjectiveControl["action"]) {
    const captured = action === "edit" || action === "delete" ? selected : goal;
    if (
      pending.current ||
      disabled ||
      !captured.revision ||
      !captured.controlAllowed
    )
      return;
    const value = text.trim();
    if (
      action === "edit" &&
      (!value || value.length > 32000 || value === captured.title.trim())
    )
      return;
    pending.current = true;
    const readVersion = ++controlReadVersion.current;
    setBusy(action);
    setError("");
    let accepted = false;
    try {
      const base = {
        objectiveId: captured.id,
        projectId: captured.projectId,
        conversationId: captured.conversationId,
        revision: captured.revision,
      };
      await applicationCall(
        "objective.control",
        action === "edit"
          ? ({
              ...base,
              action,
              statedObjective: value,
            } satisfies ObjectiveControl)
          : ({ ...base, action } satisfies ObjectiveControl),
      );
      accepted = true;
    } catch (cause) {
      if (alive.current) {
        if (action === "delete") setView("reading");
        setError(
          cause instanceof Error
            ? cause.message
            : t("common_a.objectiveDialog.actionUnconfirmed"),
        );
      }
    } finally {
      // The actual command receipt/error ends the control interaction. A
      // separate workspace read may fail or wait without prolonging it.
      pending.current = false;
      if (alive.current) {
        setBusy("");
        if (accepted && action === "delete") onClose();
        else if (accepted) {
          setView("reading");
          setFeedback(
            action === "edit" ? t("common_a.objectiveDialog.saved") : "",
          );
        }
      }
      void client
        .refreshView()
        .catch(() => false)
        .then((refreshed) => {
          if (
            !refreshed &&
            accepted &&
            action !== "delete" &&
            alive.current &&
            controlReadVersion.current === readVersion
          )
            setError(t("common_a.objectiveDialog.refreshFailed"));
        });
    }
  }
  async function supplement() {
    if (!supplementDisabled && goal.pendingUserInput && onReplyObjective) {
      onClose();
      requestAnimationFrame(() => onReplyObjective(goal, threads));
      return;
    }
    if (pending.current || supplementDisabled || !target || !onSupplement)
      return;
    pending.current = true;
    setBusy("supplement");
    setError("");
    try {
      await onSupplement(target);
    } catch (cause) {
      if (alive.current)
        setError(
          cause instanceof Error
            ? cause.message
            : t("common_a.objectiveDialog.supplementError"),
        );
    } finally {
      pending.current = false;
      if (alive.current) setBusy("");
    }
  }
  async function copy() {
    try {
      await copyText(goal.title);
      if (alive.current) setFeedback(t("common_a.objectiveDialog.copied"));
    } catch {
      if (alive.current) setError(t("common_a.objectiveDialog.copyFailed"));
    }
  }
  const title = {
    reading: t("common_a.objectiveDialog.titleReading"),
    edit: t("common_a.objectiveDialog.titleEdit"),
    records: t("common_a.objectiveDialog.titleRecords"),
    delete: t("common_a.objectiveDialog.titleDelete"),
  }[view];
  return (
    <Dialog
      ref={dialog}
      className="subject-objective-dialog"
      aria-labelledby={titleId}
      aria-describedby={
        view === "delete" || view === "edit" ? descriptionId : undefined
      }
      data-view={view}
      data-confirmation={view === "delete"}
      aria-busy={!!busy}
      initialFocus={body}
      managedModal
      size="lg"
      closedby={view === "reading" && !busy ? "any" : "closerequest"}
      onCancel={(event) => {
        event.stopPropagation();
        if (pending.current || view !== "reading") {
          event.preventDefault();
          if (!pending.current) changeView("reading");
        }
        // Let native light-dismiss complete before React removes the dialog.
        // Backdrop touchstart separately suppresses compatibility mouse events.
      }}
      onClose={onClose}
    >
      <DialogHeader className="items-start">
        <div className="subject-objective-dialog-heading flex flex-col gap-0.5 min-w-0">
          <DialogTitle id={titleId}>{title}</DialogTitle>
          {view === "reading" && (
            <p className="muted text-xs text-muted-foreground" role="status">
              {feedback ||
                (statusFresh
                  ? objectiveDetailStatus(
                      goal.status,
                      goal.readiness,
                      goal.waitKinds,
                    )
                  : t("common_a.objectiveDialog.statusUnavailable"))}
            </p>
          )}
        </div>
        <div
          className="subject-objective-toolbar flex items-center gap-1 shrink-0"
          role="group"
          aria-label={t("common_a.objectiveDialog.actionsLabel")}
        >
          {view === "reading" ? (
            <>
              <Tooltip
                label={
                  unavailable ||
                  (goal.status !== "active"
                    ? t("common_a.objectiveDialog.supplementAfterResume")
                    : !target || !onSupplement
                      ? t("common_a.objectiveDialog.supplementNoTarget")
                      : t("common_a.objectiveDialog.supplement"))
                }
              >
                <Button
                  variant="ghost"
                  size="icon"
                  className={goal.pendingUserInput ? "needs-input" : undefined}
                  ref={
                    goal.pendingUserInput
                      ? observeSupplementAttention
                      : undefined
                  }
                  aria-label={t("common_a.objectiveDialog.supplement")}
                  disabled={supplementDisabled}
                  onClick={() => void supplement()}
                >
                  {busy === "supplement" ? (
                    <LoaderCircle className="busy-icon" aria-hidden="true" />
                  ) : (
                    <MessageSquarePlus aria-hidden="true" />
                  )}
                </Button>
              </Tooltip>
              <Tooltip label={t("common_a.objectiveDialog.copyFull")}>
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={t("common_a.objectiveDialog.copyFull")}
                  disabled={!bodyReady}
                  onClick={() => void copy()}
                >
                  <Copy aria-hidden="true" />
                </Button>
              </Tooltip>
              <Tooltip
                label={
                  unavailable ||
                  (resumable
                    ? t("common_a.objectiveDialog.resume")
                    : t("common_a.objectiveDialog.pause"))
                }
              >
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={
                    resumable
                      ? t("common_a.objectiveDialog.resume")
                      : t("common_a.objectiveDialog.pause")
                  }
                  disabled={disabled || !editable}
                  onClick={() => void control(resumable ? "resume" : "pause")}
                >
                  {busy === "pause" || busy === "resume" ? (
                    <LoaderCircle className="busy-icon" aria-hidden="true" />
                  ) : resumable ? (
                    <Play aria-hidden="true" />
                  ) : (
                    <Pause aria-hidden="true" />
                  )}
                </Button>
              </Tooltip>
              <ComposerOptions
                label={t("common_a.objectiveDialog.moreActions")}
                menuLabel={t("common_a.objectiveDialog.optionsMenu")}
                below
                triggerRef={more}
                triggerClassName="icon-button"
                triggerDisabled={!!busy}
                menuClassName="subject-objective-menu"
                options={[
                  {
                    label: t("common_a.objectiveDialog.titleEdit"),
                    icon: <Pencil />,
                    disabled: disabled || !editable || !bodyReady,
                    onSelect: () => changeView("edit"),
                  },
                  {
                    label: t("common_a.objectiveDialog.titleRecords"),
                    icon: <History />,
                    onSelect: () => changeView("records"),
                  },
                  {
                    label: t("common_a.objectiveDialog.delete"),
                    icon: <Trash2 />,
                    destructive: true,
                    disabled: disabled || goal.status === "cancelled",
                    onSelect: () => changeView("delete"),
                  },
                ]}
              />
            </>
          ) : (
            view !== "delete" && (
              <Tooltip label={t("common_a.objectiveDialog.back")}>
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={t("common_a.objectiveDialog.back")}
                  disabled={!!busy}
                  onClick={() => changeView("reading")}
                >
                  <ArrowLeft aria-hidden="true" />
                </Button>
              </Tooltip>
            )
          )}
          <Tooltip label={t("common_a.objectiveDialog.close")}>
            <DialogClose
              aria-label={t("common_a.objectiveDialog.close")}
              disabled={!!busy}
              onClick={onClose}
            />
          </Tooltip>
        </div>
      </DialogHeader>
      {view === "reading" && (
        <div
          ref={body}
          className="subject-objective-dialog-text"
          role="region"
          aria-label={t("common_a.objectiveDialog.fullRegionLabel")}
          tabIndex={0}
        >
          {bodyError && <FieldError>{bodyError}</FieldError>}
          {!bodyReady && !bodyError && (
            <p role="status" className="muted">
              {t("common_a.objectiveDialog.loadingFull")}
            </p>
          )}
          {goal.title
            .split(/(\r?\n+)/)
            .map((part, index) =>
              /^\r?\n/.test(part) ? (
                part
              ) : part ? (
                <p key={index}>{part}</p>
              ) : null,
            )}
        </div>
      )}
      {view === "edit" && (
        <>
          <p id={descriptionId} className="subject-objective-hint">
            {t("common_a.objectiveDialog.editHint")}
          </p>
          <Textarea
            ref={editor}
            className="subject-objective-editor text-[length:var(--ui-detail-body-font-size)] leading-[var(--ui-detail-body-line-height)]"
            aria-label={t("common_a.objectiveDialog.contentLabel")}
            value={text}
            disabled={!!busy}
            maxLength={32000}
            onChange={(event) => setText(event.target.value)}
          />
          {selected.revision !== goal.revision && (
            <p className="subject-objective-hint">
              {t("common_a.objectiveDialog.staleRevision")}
            </p>
          )}
        </>
      )}
      {view === "records" && (
        <div
          ref={body}
          className="subject-objective-records"
          role="region"
          aria-label={t("common_a.objectiveDialog.recordsRegionLabel")}
          tabIndex={0}
        >
          {threads.length ? (
            threads.map((thread) => {
              const status = executionActivityStatus(
                thread,
                client.online &&
                  executionActivityThreadAvailable(
                    thread,
                    client.boot!.runtime,
                  ),
              );
              return (
                <Button
                  unstyled
                  key={thread.id}
                  className="subject-objective-record"
                  onClick={() => {
                    onClose();
                    onSelect(
                      executionActivityScope(thread, client.boot!.workspace),
                    );
                  }}
                >
                  <ExecutionStatusIcon kind={status.kind} size={18} />
                  <span>
                    <strong>{thread.title}</strong>
                    <small>{status.label}</small>
                  </span>
                  <ChevronRight />
                </Button>
              );
            })
          ) : (
            <p className="muted">{t("common_a.objectiveDialog.noRecords")}</p>
          )}
          {client.boot!.runtime.activity?.truncated && (
            <p className="subject-objective-hint">
              {t("common_a.objectiveDialog.recordsTruncated")}
            </p>
          )}
        </div>
      )}
      {view === "delete" && (
        <p id={descriptionId} className="subject-objective-delete-warning">
          {t("common_a.objectiveDialog.deleteWarning")}
        </p>
      )}
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      {(view === "delete" || view === "edit") && (
        <DialogFooter
          role="group"
          aria-label={
            view === "delete"
              ? t("common_a.objectiveDialog.deleteConfirmActions")
              : t("common_a.objectiveDialog.editActions")
          }
        >
          <Button
            ref={cancel}
            variant="secondary"
            disabled={!!busy}
            onClick={() => changeView("reading")}
          >
            {view === "delete"
              ? t("common_a.objectiveDialog.keepObjective")
              : t("common_a.objectiveDialog.cancel")}
          </Button>
          <Button
            variant={view === "delete" ? "destructive" : "primary"}
            disabled={
              disabled ||
              (view === "edit" &&
                (!text.trim() ||
                  text.trim() === selected.title.trim() ||
                  selected.revision !== goal.revision))
            }
            onClick={() => void control(view === "delete" ? "delete" : "edit")}
          >
            {busy
              ? busy === "delete"
                ? t("common_a.objectiveDialog.deleting")
                : t("common_a.objectiveDialog.saving")
              : view === "delete"
                ? t("common_a.objectiveDialog.confirmDelete")
                : t("common_a.objectiveDialog.saveChanges")}
          </Button>
        </DialogFooter>
      )}
    </Dialog>
  );
}
