import { useExecutionInspection } from "./features/execution/useExecutionInspection.js";
import { ExecutionControlActions } from "./features/execution/ExecutionControlActions.js";
import { ExecutionJobCard } from "./features/execution/ExecutionJobCard.js";
import { ExecutionDataView } from "./features/execution/ExecutionDataView.js";
import { Tooltip } from "./ui/Tooltip.js";
import {
  executionSnapshotJobPresentation,
  executionJobsInReadingOrder,
  executionResultSummary,
} from "./execution-presentation.js";
import { useRef } from "react";
import { FileText, RefreshCw } from "lucide-react";
import { ComputerViewButton } from "./features/execution/ComputerViewButton.js";
import { executionThreadGroups } from "./execution-thread-groups.js";
import { executionActivityStatus } from "./execution-activity.js";
import { ExecutionStatusIcon } from "./ExecutionStatusIcon.js";
import { ApprovalDetails, ApprovalActions } from "./ApprovalCard.js";
import { isSecretInputApproval } from "../../../packages/core/src/execution.js";
import { SecretInputApprovalCard } from "./features/keychain/SecretInputApprovalCard.js";
import type { ExecutionReadScope, SealedForkRound } from "../../../packages/core/src/execution.js";
import type { WorkspaceClient } from "./client.js";
import {
  executionModelLabel,
  executionModelDescription,
} from "./execution-model.js";
import {
  executionTargetLabel,
  executionTargetDescription,
  ExecutionTargetIcon,
} from "./execution-target.js";
import {
  Button,
  Dialog,
  DialogClose,
  DialogHeader,
  DialogTitle,
  FieldError,
} from "./components/ui/index.js";
import { t, useLocale } from "./i18n/index.js";
function formatSealedElapsed(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  const totalSeconds = ms / 1000;
  if (totalSeconds < 60) return `${totalSeconds.toFixed(1)}s`;
  const mins = Math.floor(totalSeconds / 60);
  const secs = Math.round(totalSeconds % 60);
  return `${mins}m ${secs}s`;
}

function sealedActivityLabels(round: SealedForkRound): string[] {
  const actions = round.actions ?? [];
  if (!actions.length) {
    if (round.status === "failed") return [t("execution.sealed.roundFailed")];
    if (round.status === "completed") return [t("execution.sealed.roundCompleted")];
    return [t("execution.sealed.unconfirmed")];
  }
  const labels = actions.map((a) => {
    let label = a.tool === "recall"
      ? t("execution.sealed.recall")
      : a.tool === "context_tx"
        ? t("execution.sealed.editMind")
        : a.file ? t("execution.sealed.readFile", { file: a.file }) : t("execution.sealed.read");
    if (a.page) label += t("execution.sealed.page", { page: a.page });
    if (a.offset) {
      label += a.file && /\.(md|txt|markdown)$/i.test(a.file)
        ? t("execution.sealed.fromChar", { start: (a.offset + 1).toLocaleString() })
        : t("execution.sealed.offset", { offset: a.offset.toLocaleString() });
    }
    return a.ok === false ? t("execution.sealed.toolFailed", { label }) : label;
  });
  const more = (round.actionCount ?? labels.length) - labels.length;
  if (more > 0) labels.push(t("execution.sealed.moreActions", { count: more }));
  return labels;
}

function sealedFailureReasonLabel(reason: string): string {
  switch (reason) {
    case "timeout":
      return t("execution.sealed.reasonTimeout");
    case "round_limit":
      return t("execution.sealed.reasonRoundLimit");
    case "input_too_large":
      return t("execution.sealed.reasonInputTooLarge");
    case "model_not_authorized":
      return t("execution.sealed.reasonModelNotAuthorized");
    case "model_route_changed":
      return t("execution.sealed.reasonModelRouteChanged");
    case "outcome_unknown":
      return t("execution.sealed.reasonOutcomeUnknown");
    case "authorization_revoked":
      return t("execution.sealed.reasonAuthorizationRevoked");
    case "tool_not_available":
    case "invalid_tool_batch":
    case "ambiguous_tool_request":
      return t("execution.sealed.reasonTool");
    case "file_version_changed":
    case "material_unavailable":
      return t("execution.sealed.reasonChanged");
    case "model_media_unsupported":
      return t("execution.sealed.reasonMedia");
    case "journal_quota_exceeded":
    case "journal_record_too_large":
      return t("execution.sealed.reasonJournal");
    case "replay_mismatch":
      return t("execution.sealed.reasonReplay");
    case "model_response_incomplete":
    case "invalid_answer":
      return t("execution.sealed.reasonIncomplete");
    default:
      return t("execution.sealed.reasonGeneric", { reason });
  }
}

export function ExecutionDialog({
  client,
  scope,
  onClose,
  onOpen,
  embedded = false,
  hideEmpty = false,
  collapseJobsByDefault = false,
}: {
  client: WorkspaceClient;
  scope: ExecutionReadScope;
  onClose: () => void;
  onOpen: (id: string) => void;
  embedded?: boolean;
  hideEmpty?: boolean;
  collapseJobsByDefault?: boolean;
}) {
  useLocale();
  const dialog = useRef<HTMLDialogElement>(null);
  const {
    snapshot,
    error,
    busy,
    notice,
    result,
    producedId,
    refresh,
    control,
    readResult,
    readRequest,
    loadMore,
  } = useExecutionInspection({ client, scope, dialog, embedded });
  const readOnly = "runtime" in scope;
  const jobs = executionJobsInReadingOrder(snapshot?.jobs ?? []);
  const branchIds = [...new Set(jobs.map((job) => job.thread_id))];
  const groups = executionThreadGroups(snapshot);
  const grouped = !!snapshot?.threads && groups.length > 1;
  const sealedThread =
    snapshot?.threads?.length === 1 && snapshot.threads[0]?.sealedFork
      ? snapshot.threads[0]
      : undefined;
  const sealedFork = sealedThread?.sealedFork;
  const foldEmbeddedJobs =
    embedded &&
    collapseJobsByDefault &&
    !snapshot?.approvals.length &&
    (jobs.length > 0 || grouped);

  const approvalsSection = snapshot?.approvals.map((approval) =>
    isSecretInputApproval(approval) && !readOnly && !("runtime" in scope) ? (
      <SecretInputApprovalCard
        key={approval.request.approval_id}
        entry={{ scope, approval }}
        client={client}
        available={!busy && !error && client.online}
        onDone={() => void refresh()}
      />
    ) : (
      <section
        className="execution-approval"
        key={approval.request.approval_id}
      >
        <ApprovalDetails approval={approval} />
        {!readOnly && (
          <div className="execution-actions">
            <ApprovalActions
              approval={approval}
              jobs={snapshot.jobs}
              disabled={
                !!busy ||
                !!error ||
                !client.online ||
                client.approvalSubmitted(
                  approval.request.approval_id,
                  approval.fingerprint,
                )
              }
              onDecide={(action) =>
                control(action, grouped ? approval.request.thread_id : undefined)
              }
            />
          </div>
        )}
      </section>
    ),
  );

  const groupsList = groups.map((group) => {
    const status = group.thread
      ? executionActivityStatus(group.thread, client.online && !error)
      : undefined;
    return (
      <section
        key={group.id}
        className={grouped ? "execution-thread-group" : undefined}
        data-execution-thread={group.thread?.id}
        data-thread-depth={group.depth}
        style={
          grouped
            ? { paddingInlineStart: Math.min(group.depth, 3) * 8 }
            : undefined
        }
      >
        {grouped && group.thread && (
          <header className="execution-thread-heading">
            <span
              className="execution-thread-state"
              data-status={status?.kind}
              title={status?.label}
            >
              <ExecutionStatusIcon kind={status?.kind} size={18} />
            </span>
            <div className="execution-thread-heading-body">
              <div className="execution-thread-heading-top">
                <small className="execution-thread-role">
                  {group.depth > 0
                    ? t("execution.dialog.subtask")
                    : t("execution.dialog.mainExecution")}
                </small>
                <span
                  className="execution-thread-status"
                  data-status={status?.kind}
                  title={status?.label}
                >
                  {status?.label}
                </span>
              </div>
              <strong title={group.thread.title}>
                {group.thread.title ||
                  (group.depth > 0
                    ? t("execution.dialog.subtask")
                    : t("execution.dialog.thisRun"))}
              </strong>
              <div className="execution-thread-meta">
                <small
                  title={executionModelDescription(group.thread.executionModel)}
                >
                  {executionModelLabel(group.thread.executionModel)}
                </small>
                {group.thread.executionTarget && (
                  <small
                    className="execution-thread-target"
                    title={executionTargetDescription(
                      group.thread.executionTarget,
                    )}
                  >
                    <ExecutionTargetIcon target={group.thread.executionTarget} />
                    <span>
                      {executionTargetLabel(group.thread.executionTarget)}
                    </span>
                  </small>
                )}
              </div>
            </div>
          </header>
        )}
        {grouped && group.thread?.summary && (
          <p className="execution-thread-summary">{group.thread.summary}</p>
        )}
        {group.thread?.lifecycle === "open" &&
          (!embedded || group.depth > 0) &&
          !(
            "runtime" in scope &&
            scope.runtime.delegation &&
            group.depth > 0
          ) && (
            <ExecutionControlActions
              key={`${client.boot!.csrfToken}:${group.thread.id}`}
              scope={{ ...scope, threadId: group.thread.id }}
              stopLabel={
                group.depth > 0
                  ? t("execution.dialog.stopSubtask")
                  : t("execution.control.stop")
              }
              compact={group.depth === 0}
              thread={group.thread}
              disabled={!!busy || !!error || !client.online}
              onControl={async (action) => {
                await client.controlExecution({
                  scope: { ...scope, threadId: group.thread!.id },
                  action,
                });
                await refresh();
              }}
            />
          )}
        <ComputerViewButton
          group={group}
          scope={scope}
          disabled={!client.online || !!error}
          onOpen={embedded ? undefined : onClose}
        />
        <div className={grouped ? "execution-thread-timeline" : undefined}>
          {group.jobs.map((job) => {
            const presentation = executionSnapshotJobPresentation(
              job,
              client.boot!.workspace,
            );
            return (
              <ExecutionJobCard
                key={job.id}
                job={job}
                presentation={presentation}
                branchNumber={
                  !grouped && branchIds.length > 1
                    ? branchIds.indexOf(job.thread_id) + 1
                    : undefined
                }
                busy={!!busy}
                stopDisabled={
                  readOnly || !!busy || !!error || !!job.cancel_requested_at
                }
                readOnly={readOnly}
                resultAvailable={result?.id === job.id && result.available}
                onReadResult={() => void readResult(job.id)}
                onReadRequest={() => void readRequest(job.id)}
                onStop={() =>
                  void control(
                    {
                      type: "cancel-job",
                      jobId: job.id,
                      revision: job.revision,
                    },
                    grouped ? job.thread_id : undefined,
                  )
                }
              >
                {result?.id === job.id && (
                  <>
                    {executionResultSummary(result.text) && (
                      <p>{executionResultSummary(result.text)}</p>
                    )}
                    {producedId && (
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => {
                          onOpen(producedId!);
                          onClose();
                        }}
                      >
                        <FileText size={14} aria-hidden="true" />
                        {client.boot?.workspace.artifacts.find(
                          (a) => a.id === producedId,
                        )?.title ??
                          client.contentCatalog.find(
                            (entry) => entry.id === producedId,
                          )?.title ??
                          t("execution.dialog.openArtifact")}
                      </Button>
                    )}
                    <ExecutionDataView
                      label={t("execution.sidebar.result")}
                      text={result.available ? result.text : ""}
                      truncated={result.truncated}
                      emptyText={
                        result.available
                          ? t("execution.dialog.emptyResult")
                          : t("execution.dialog.noFinalResult")
                      }
                    />
                    {result.truncated && (
                      <small>{t("execution.dialog.resultTruncated")}</small>
                    )}
                  </>
                )}
              </ExecutionJobCard>
            );
          })}
        </div>
      </section>
    );
  });

  const loadMoreButton =
    snapshot?.nextJobCursor || snapshot?.nextApprovalCursor ? (
      <Button
        variant="secondary"
        size="sm"
        disabled={!!busy}
        onClick={() => void loadMore()}
      >
        {t("execution.dialog.loadMore")}
      </Button>
    ) : null;

  const sealedSection = sealedFork ? (
    <section
      className="execution-sealed-panel"
      aria-label={t("execution.sealed.roundsHeading")}
    >
      {(sealedFork.frames > 0 ||
        sealedFork.observations > 0 ||
        sealedFork.historical) && (
        <div className="execution-sealed-meta">
          {(sealedFork.frames > 0 || sealedFork.observations > 0) && (
            <span>
              {t("execution.sealed.snapshotMeta", {
                frames: sealedFork.frames,
                observations: sealedFork.observations,
              })}
            </span>
          )}
          {sealedFork.historical && (
            <small>{t("execution.sealed.privateNotice")}</small>
          )}
        </div>
      )}
      {!sealedFork.available && (
        <p className="muted execution-empty">
          {t("execution.sealed.unavailable")}
        </p>
      )}
      {sealedFork.failureReason && (
        <p className="delivery-error" role="alert">
          {sealedFailureReasonLabel(sealedFork.failureReason)}
        </p>
      )}
      {(sealedFork.rounds.length > 0 || sealedFork.activeRound != null) && (
        <ul className="execution-sealed-rounds">
          {sealedFork.activeRound != null &&
            !sealedFork.rounds.some((r) => r.round === sealedFork.activeRound) && (
              <li className="execution-sealed-round" data-status="running">
                <span className="execution-sealed-round-status">
                  {t("execution.sealed.roundRunning")}
                </span>
              </li>
            )}
          {sealedFork.rounds.map((round) => {
            const labels = sealedActivityLabels(round);
            return (
              <li key={round.round} className="execution-sealed-round" data-status={round.status}>
                <div className="execution-sealed-round-name">
                  {labels.length === 1 ? labels[0] : (
                    <details>
                      <summary>
                        {t("execution.sealed.batch", {
                          first: labels[0]!,
                          count: round.actionCount ?? labels.length,
                        })}
                      </summary>
                      {labels.slice(1).map((label, i) => <div key={i}>{label}</div>)}
                    </details>
                  )}
                </div>
                <div className="execution-sealed-round-metrics">
                  {round.repeated && <span className="execution-sealed-round-status">{t("execution.sealed.repeated")} · </span>}
                  {round.elapsedMs > 0 ? formatSealedElapsed(round.elapsedMs) : ""}
                  {round.elapsedMs > 0 && round.usage?.totalTokens ? " · " : ""}
                  {round.usage?.totalTokens
                    ? t("execution.sealed.tokens", { count: round.usage.totalTokens.toLocaleString() })
                    : ""}
                </div>
              </li>
            );
          })}
          {sealedFork.completedRounds > sealedFork.rounds.length && (
            <li className="muted">{t("execution.sealed.recent", {
              shown: sealedFork.rounds.length, total: sealedFork.completedRounds,
            })}</li>
          )}
        </ul>
      )}
      {sealedFork.resultPreview !== undefined && (
        <div className="execution-sealed-result">
          <ExecutionDataView
            label={t("execution.sealed.resultHeading")}
            text={sealedFork.resultPreview}
            truncated={sealedFork.resultTruncated}
            emptyText={t("execution.dialog.emptyResult")}
          />
          {sealedFork.resultTruncated && (
            <small className="muted">
              {t("execution.sealed.resultTruncated", {
                chars:
                  sealedFork.resultChars ?? sealedFork.resultPreview.length,
              })}
            </small>
          )}
        </div>
      )}
    </section>
  ) : null;

  const content = (
    <>
      {!embedded && (
        <DialogHeader>
          <div className="flex items-baseline gap-2 min-w-0">
            <DialogTitle id="execution-title">
              {t("execution.dialog.title")}
            </DialogTitle>
            <p className="text-xs text-muted-foreground">
              {scope.threadId
                ? t("execution.dialog.thisRun")
                : t("execution.dialog.currentChat")}
            </p>
          </div>
          <DialogClose
            onClick={onClose}
            aria-label={t("execution.dialog.close")}
          />
        </DialogHeader>
      )}
      {error && <FieldError>{error}</FieldError>}
      {notice && (
        <p role="status" className="execution-notice">
          {notice}
        </p>
      )}
      {!foldEmbeddedJobs &&
        (!embedded ||
          error ||
          !!snapshot?.jobs.length ||
          !!snapshot?.approvals.length ||
          !!sealedFork ||
          snapshot?.threadsTruncated) && (
          <div className="execution-dialog-toolbar">
            <span className={embedded ? "execution-steps-label" : "muted"}>
              {snapshot?.approvals.length
                ? t("execution.dialog.singleApproval")
                : sealedFork && !snapshot?.jobs.length
                  ? t("execution.sealed.roundsHeading")
                  : embedded
                    ? t("execution.dialog.steps")
                    : ""}
            </span>
            <Tooltip label={t("execution.dialog.refresh")}>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={t("execution.dialog.refresh")}
                onClick={() => void refresh()}
              >
                <RefreshCw size={14} aria-hidden="true" />
              </Button>
            </Tooltip>
          </div>
        )}
      {snapshot?.threadsTruncated && (
        <small className="execution-history-bound">
          {t("execution.dialog.threadsTruncated")}
        </small>
      )}
      {!snapshot && !error && !hideEmpty && (
        <p className="muted">{t("execution.dialog.loading")}</p>
      )}
      {foldEmbeddedJobs ? (
        <details className="execution-embedded-fold">
          <summary className="execution-embedded-fold-summary">
            <span>
              {t("execution.dialog.rawToolCalls", { count: jobs.length })}
            </span>
            <Tooltip label={t("execution.dialog.refresh")}>
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label={t("execution.dialog.refresh")}
                onClick={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  void refresh();
                }}
              >
                <RefreshCw size={13} aria-hidden="true" />
              </Button>
            </Tooltip>
          </summary>
          <div className="execution-list">
            {sealedSection}
            {groupsList}
          </div>
          {loadMoreButton}
        </details>
      ) : (
        <>
          <div className="execution-list">
            {approvalsSection}
            {sealedSection}
            {snapshot &&
              !snapshot.jobs.length &&
              !snapshot.approvals.length &&
              !sealedFork &&
              !grouped && (
                <p className="muted execution-empty">
                  {hideEmpty ? null : t("execution.dialog.empty")}
                </p>
              )}
            {groupsList}
          </div>
          {loadMoreButton}
        </>
      )}
    </>
  );
  return embedded ? (
    <section
      className="execution-details"
      aria-label={t("execution.dialog.embeddedLabel")}
    >
      {content}
    </section>
  ) : (
    <Dialog
      ref={dialog}
      managedModal={false}
      className="library-dialog execution-dialog"
      aria-labelledby="execution-title"
      size="xl"
      onClose={onClose}
    >
      {content}
    </Dialog>
  );
}
