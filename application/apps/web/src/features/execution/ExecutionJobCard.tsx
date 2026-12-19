import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { CircleCheck, Code2, Eye, Square } from "lucide-react";
import type { ExecutionSnapshot } from "../../../../../packages/core/src/execution.js";
import type { executionSnapshotJobPresentation } from "../../execution-presentation.js";
import { RunningActivityIcon } from "../../RunningActivityIcon.js";
import { Tooltip } from "../../ui/Tooltip.js";
import { ExecutionRequestDetails } from "./ExecutionDataView.js";
import { ExecutionCommandPreview } from "./ExecutionCommandPreview.js";
import {
  executionJobTarget,
  executionTargetDescription,
  executionTargetLabel,
  ExecutionTargetIcon,
} from "../../execution-target.js";
import { Button } from "../../components/ui/index.js";
import { t, useLocale } from "../../i18n/index.js";
import { intlLocale } from "../../i18n/format.js";

/** Display only. The inspection controller/caller owns scope, authorization,
 * requests and receipts. Only explicit disclosure opens physical arguments. */
export function ExecutionJobCard({
  job,
  presentation,
  branchNumber,
  busy,
  stopDisabled,
  readOnly = false,
  resultAvailable,
  onReadResult,
  onReadRequest,
  onStop,
  children,
}: {
  job: ExecutionSnapshot["jobs"][number];
  presentation: ReturnType<typeof executionSnapshotJobPresentation>;
  branchNumber?: number;
  busy: boolean;
  stopDisabled: boolean;
  readOnly?: boolean;
  resultAvailable: boolean;
  onReadResult: () => void;
  onReadRequest?: () => void;
  onStop: () => void;
  children?: ReactNode;
}) {
  useLocale();
  const [technical, setTechnical] = useState(false);
  const [resultExpanded, setResultExpanded] = useState(false);
  const technicalId = useId();
  const resultId = useId();
  const resultRegion = useRef<HTMLDivElement>(null);
  const resultVisible = resultExpanded && Boolean(children);
  useLayoutEffect(() => {
    if (resultVisible)
      resultRegion.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [resultVisible]);
  const stoppable = ["queued", "waiting_approval", "running"].includes(
    job.status,
  );
  const target = executionJobTarget(job);
  return (
    <section className="execution-job" data-job-id={job.id}>
      <header>
        <strong title={presentation.title}>{presentation.title}</strong>
        {job.status === "succeeded" ? (
          <Tooltip label={presentation.statusLabel}>
            <span
              className="job-status succeeded"
              role="img"
              aria-label={presentation.statusLabel}
            >
              <CircleCheck size={16} aria-hidden="true" />
            </span>
          </Tooltip>
        ) : (
          <span className={`job-status ${job.status}`}>
            {job.status === "running" && !job.cancel_requested_at && (
              <RunningActivityIcon />
            )}
            {presentation.statusLabel}
          </span>
        )}
      </header>
      {presentation.detail && (
        <p className="execution-object">{presentation.detail}</p>
      )}
      <ExecutionCommandPreview job={job} />
      {job.error && <p className="delivery-error">{job.error}</p>}
      {presentation.result && (
        <p
          className="execution-step-result"
          aria-label={t("execution.job.resultSummary")}
          title={presentation.result}
        >
          {presentation.result}
        </p>
      )}
      <div className="execution-step-meta">
        <div className="execution-step-meta-info">
          <small className="execution-step-time">
            {branchNumber !== undefined &&
              t("execution.job.branchPrefix", { number: branchNumber })}
            <time dateTime={job.created_at}>
              {new Date(job.created_at).toLocaleString(intlLocale())}
            </time>
          </small>
          {target && (
            <span
              className="execution-job-target"
              title={executionTargetDescription(target)}
            >
              <ExecutionTargetIcon target={target} />
              <span>{executionTargetLabel(target)}</span>
            </span>
          )}
        </div>
        <div className="execution-step-actions">
          <Tooltip label={t("execution.job.technicalDetails")}>
            <Button
              unstyled
              type="button"
              aria-label={t("execution.job.technicalDetails")}
              aria-expanded={technical}
              aria-controls={technicalId}
              onClick={() => {
                setTechnical(!technical);
                if (!technical && job.request_loaded === false)
                  onReadRequest?.();
              }}
            >
              <Code2 size={16} aria-hidden="true" />
            </Button>
          </Tooltip>
          {job.result_event_id && (
            <Tooltip label={t("execution.job.viewResult")}>
              <Button
                unstyled
                type="button"
                aria-label={t("execution.job.viewResult")}
                aria-expanded={resultVisible}
                aria-controls={resultId}
                disabled={busy}
                onClick={() => {
                  if (resultVisible) setResultExpanded(false);
                  else {
                    setResultExpanded(true);
                    // A final receipt already belongs to this exact job/scope.
                    // Collapse is local; an unfinished receipt must be reread.
                    if (!resultAvailable) onReadResult();
                  }
                }}
              >
                <Eye size={16} aria-hidden="true" />
              </Button>
            </Tooltip>
          )}
          {stoppable && !readOnly && (
            <Tooltip label={t("execution.job.stopJob")}>
              <Button
                unstyled
                type="button"
                className="execution-step-stop"
                aria-label={t("execution.job.stopJob")}
                disabled={stopDisabled}
                onClick={onStop}
              >
                <Square size={12} fill="currentColor" aria-hidden="true" />
              </Button>
            </Tooltip>
          )}
        </div>
      </div>
      {job.exit_code != null && job.exit_code !== 0 && (
        <small className="execution-exit-code">
          {t("execution.job.exitCode", { code: job.exit_code })}
        </small>
      )}
      {technical && (
        <div className="execution-technical" id={technicalId}>
          {job.request_loaded === false ? (
            <p role="status" className="muted">
              {t("execution.job.loadingArgs")}
            </p>
          ) : (
            <ExecutionRequestDetails job={job} />
          )}
        </div>
      )}
      {resultVisible && (
        <div
          ref={resultRegion}
          className="execution-result"
          id={resultId}
          role="region"
          aria-label={t("execution.job.returnedResult")}
        >
          {children}
        </div>
      )}
    </section>
  );
}
