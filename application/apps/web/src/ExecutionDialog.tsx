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
import { type ExecutionReadScope } from "../../../packages/core/src/execution.js";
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
  const foldEmbeddedJobs =
    embedded &&
    collapseJobsByDefault &&
    !snapshot?.approvals.length &&
    (jobs.length > 0 || grouped);

  const approvalsSection = snapshot?.approvals.map((approval) => (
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
  ));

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
                  {group.depth > 0 ? "子任务" : "主执行"}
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
                {group.thread.title || (group.depth > 0 ? "子任务" : "本次执行")}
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
              stopLabel={group.depth > 0 ? "停止此子任务" : "停止"}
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
                          "打开成果"}
                      </Button>
                    )}
                    <ExecutionDataView
                      label="结果"
                      text={result.available ? result.text : ""}
                      truncated={result.truncated}
                      emptyText={
                        result.available ? "执行返回了空内容。" : "尚无最终结果。"
                      }
                    />
                    {result.truncated && (
                      <small>结果较长，当前显示前 64,000 个字符。</small>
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
        加载更多执行记录
      </Button>
    ) : null;

  const content = (
    <>
      {!embedded && (
        <DialogHeader>
          <div className="flex items-baseline gap-2 min-w-0">
            <DialogTitle id="execution-title">执行记录</DialogTitle>
            <p className="text-xs text-muted-foreground">
              {scope.threadId ? "本次执行" : "当前对话"}
            </p>
          </div>
          <DialogClose onClick={onClose} aria-label="关闭执行记录" />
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
          snapshot?.threadsTruncated) && (
          <div className="execution-dialog-toolbar">
            <span className={embedded ? "execution-steps-label" : "muted"}>
              {snapshot?.approvals.length
                ? "单次授权"
                : embedded
                  ? "执行步骤"
                  : ""}
            </span>
            <Tooltip label="刷新执行记录">
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="刷新执行记录"
                onClick={() => void refresh()}
              >
                <RefreshCw size={14} aria-hidden="true" />
              </Button>
            </Tooltip>
          </div>
        )}
      {snapshot?.threadsTruncated && (
        <small className="execution-history-bound">
          部分子任务记录尚未载入
        </small>
      )}
      {!snapshot && !error && !hideEmpty && (
        <p className="muted">正在读取执行记录…</p>
      )}
      {foldEmbeddedJobs ? (
        <details className="execution-embedded-fold">
          <summary className="execution-embedded-fold-summary">
            <span>原始工具调用明细（{jobs.length}）</span>
            <Tooltip label="刷新执行记录">
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label="刷新执行记录"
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
          <div className="execution-list">{groupsList}</div>
          {loadMoreButton}
        </details>
      ) : (
        <>
          <div className="execution-list">
            {approvalsSection}
            {snapshot &&
              !snapshot.jobs.length &&
              !snapshot.approvals.length &&
              !grouped && (
                <p className="muted execution-empty">
                  {hideEmpty ? null : "暂无工具执行记录。"}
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
    <section className="execution-details" aria-label="工具执行与审批">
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
