//! Durable execution-job control plane.
//!
//! This module deliberately stops at the persistence boundary.  It does not
//! execute a tool, own an OS process, or claim exactly-once delivery for an
//! external side effect.  In particular, restart reconciliation treats an
//! uncertain non-idempotent execution as `lost` rather than replaying it.

use std::{error::Error, fmt, sync::Arc};

use chrono::{DateTime, Utc};
use sha2::{Digest, Sha256};

use crate::event::{Event, TYPE_TOOL_OUTPUT};
use crate::memory::{
    ActionGroupFilter, ActionGroupStore, EventStore, ExecutionJobFilter, ExecutionJobMutation,
    ExecutionJobRecord, ExecutionJobStatus, ExecutionJobStore, ExecutionJobTerminal,
    ExecutionRetrySafety, NewExecutionJob, QueryFilter, WorkerCoordinationMode,
};
use crate::scheduler::{KernelResult, SchedulerKernel};

pub type ExecutionResult<T> = Result<T, Box<dyn Error + Send + Sync>>;

const JOB_ID_DOMAIN: &[u8] = b"morphz.execution-job.v1\0";

/// Immutable input used to materialize one model Action as an Execution Job.
///
/// The Job identity is intentionally absent: the manager derives it from the
/// causal `(activation_id, tool_call_id)` pair, while the Store verifies that
/// the remaining routing fields agree with the Activation and Thread.
#[derive(Debug, Clone, PartialEq)]
pub struct ExecutionJobSpec {
    pub activation_id: String,
    pub thread_id: String,
    pub agent_id: String,
    pub context_id: String,
    pub session_id: String,
    pub initiating_principal_id: Option<String>,
    pub target_id: String,
    pub tool_call_id: String,
    pub tool_name: String,
    pub request: serde_json::Value,
    pub retry_safety: ExecutionRetrySafety,
    pub requires_approval: bool,
}

impl ExecutionJobSpec {
    pub fn into_new_job(self) -> ExecutionResult<NewExecutionJob> {
        let id = deterministic_job_id(&self.activation_id, &self.tool_call_id)?;
        validate_identity_part("target_id", &self.target_id)?;
        Ok(NewExecutionJob {
            id,
            activation_id: self.activation_id,
            thread_id: self.thread_id,
            agent_id: self.agent_id,
            context_id: self.context_id,
            session_id: self.session_id,
            initiating_principal_id: self.initiating_principal_id,
            target_id: self.target_id,
            tool_call_id: self.tool_call_id,
            tool_name: self.tool_name,
            request: self.request,
            retry_safety: self.retry_safety,
            requires_approval: self.requires_approval,
        })
    }
}

/// Stable physical identity for one Action inside one Activation.
///
/// Length-prefixing prevents ambiguous concatenations, and the domain prefix
/// prevents the digest from being confused with another Morphz identity.  The
/// function is deterministic, not secret; it must never be used as a claim
/// token or an authorization credential.
pub fn deterministic_job_id(activation_id: &str, tool_call_id: &str) -> ExecutionResult<String> {
    validate_identity_part("activation_id", activation_id)?;
    validate_identity_part("tool_call_id", tool_call_id)?;

    let mut digest = Sha256::new();
    digest.update(JOB_ID_DOMAIN);
    update_length_prefixed(&mut digest, activation_id.as_bytes());
    update_length_prefixed(&mut digest, tool_call_id.as_bytes());
    Ok(format!("job_{:x}", digest.finalize()))
}

fn validate_identity_part(field: &'static str, value: &str) -> ExecutionResult<()> {
    if value.trim().is_empty() {
        return Err(Box::new(ExecutionInputError { field }));
    }
    Ok(())
}

fn update_length_prefixed(digest: &mut Sha256, value: &[u8]) {
    digest.update((value.len() as u64).to_be_bytes());
    digest.update(value);
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ExecutionInputError {
    field: &'static str,
}

impl fmt::Display for ExecutionInputError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(formatter, "Execution Job {} must not be empty", self.field)
    }
}

impl Error for ExecutionInputError {}

/// The manager operation whose optimistic-CAS result is being reported.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum JobOperation {
    Claim,
    Heartbeat,
    Requeue,
    RequestCancel,
    Finish,
    ReconcileObservedResult,
    ReconcileLost,
}

/// Typed projection of a Store mutation.  Callers must handle conflicts and
/// rejections explicitly instead of interpreting a string result as success.
#[derive(Debug, Clone, PartialEq)]
pub enum JobReceipt {
    Applied {
        operation: JobOperation,
        job: ExecutionJobRecord,
    },
    Existing {
        operation: JobOperation,
        job: ExecutionJobRecord,
    },
    Conflict {
        operation: JobOperation,
        current: ExecutionJobRecord,
    },
    Rejected {
        operation: JobOperation,
        current: ExecutionJobRecord,
        reason: String,
    },
    NotFound {
        operation: JobOperation,
    },
}

impl JobReceipt {
    pub fn from_mutation(operation: JobOperation, mutation: ExecutionJobMutation) -> Self {
        match mutation {
            ExecutionJobMutation::Updated(job) => Self::Applied { operation, job },
            ExecutionJobMutation::Existing(job) => Self::Existing { operation, job },
            ExecutionJobMutation::Conflict { current } => Self::Conflict { operation, current },
            ExecutionJobMutation::Rejected { current, reason } => Self::Rejected {
                operation,
                current,
                reason,
            },
            ExecutionJobMutation::NotFound => Self::NotFound { operation },
        }
    }

    pub fn applied_job(&self) -> Option<&ExecutionJobRecord> {
        match self {
            Self::Applied { job, .. } | Self::Existing { job, .. } => Some(job),
            _ => None,
        }
    }
}

/// A proven terminal physical fact.  Empty output is represented by an empty
/// `result_refs` vector, never by withholding completion from the model.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum JobOutcome {
    Succeeded {
        result_event_id: Option<String>,
        result_refs: Vec<String>,
        exit_code: Option<i32>,
    },
    Failed {
        result_event_id: Option<String>,
        result_refs: Vec<String>,
        error: String,
        exit_code: Option<i32>,
    },
    Cancelled {
        result_event_id: Option<String>,
        result_refs: Vec<String>,
        reason: Option<String>,
        exit_code: Option<i32>,
    },
    /// Runtime ownership was lost and external reality cannot be proved.  This
    /// is not equivalent to a normal tool failure and must remain visible.
    Lost {
        result_event_id: Option<String>,
        reason: String,
    },
}

impl From<JobOutcome> for ExecutionJobTerminal {
    fn from(outcome: JobOutcome) -> Self {
        match outcome {
            JobOutcome::Succeeded {
                result_event_id,
                result_refs,
                exit_code,
            } => Self {
                status: ExecutionJobStatus::Succeeded,
                result_event_id,
                result_refs,
                error: None,
                exit_code,
            },
            JobOutcome::Failed {
                result_event_id,
                result_refs,
                error,
                exit_code,
            } => Self {
                status: ExecutionJobStatus::Failed,
                result_event_id,
                result_refs,
                error: Some(error),
                exit_code,
            },
            JobOutcome::Cancelled {
                result_event_id,
                result_refs,
                reason,
                exit_code,
            } => Self {
                status: ExecutionJobStatus::Cancelled,
                result_event_id,
                result_refs,
                error: reason,
                exit_code,
            },
            JobOutcome::Lost {
                result_event_id,
                reason,
            } => Self {
                status: ExecutionJobStatus::Lost,
                result_event_id,
                result_refs: Vec::new(),
                error: Some(reason),
                exit_code: None,
            },
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JobClaim<'a> {
    pub worker_id: &'a str,
    pub claim_token: &'a str,
    pub lease_expires_at: DateTime<Utc>,
    pub approval_ref: Option<&'a str>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JobHeartbeat<'a> {
    pub claim_token: &'a str,
    pub lease_expires_at: DateTime<Utc>,
    /// Executors must persist this boundary before performing a side effect.
    /// It reduces the uncertainty window but does not manufacture exactly-once
    /// behavior for an external system.
    pub side_effect_started_at: Option<DateTime<Utc>>,
    pub progress_ref: Option<&'a str>,
}

const LOCAL_BACKGROUND_PROCESS_PROGRESS_KIND: &str = "local_background_process";
const EDGE_BACKGROUND_PROCESS_PROGRESS_KIND: &str = "edge_background_process";

/// Durable, fenced physical-owner checkpoint written only after a local
/// managed process has spawned. The logical ExecutionJob request is immutable
/// and is deliberately reserved before spawn, so the process identity cannot
/// be known when that request is created.
pub(crate) fn local_background_process_progress_ref(
    process_group_id: i32,
    artifact_path: &str,
) -> String {
    serde_json::json!({
        "kind": LOCAL_BACKGROUND_PROCESS_PROGRESS_KIND,
        "process_group_id": process_group_id,
        "artifact_path": artifact_path,
    })
    .to_string()
}

/// Durable physical-owner checkpoint for a process living inside an Edge
/// worker.  The PGID is meaningful only in that worker's PID namespace, so it
/// is deliberately distinct from `local_background_process` and must never be
/// passed to a central Runtime's `killpg(2)`.
pub(crate) fn edge_background_process_progress_ref(
    node_id: &str,
    process_group_id: i32,
    artifact_path: &str,
) -> String {
    serde_json::json!({
        "kind": EDGE_BACKGROUND_PROCESS_PROGRESS_KIND,
        "node_id": node_id,
        "process_group_id": process_group_id,
        "artifact_path": artifact_path,
    })
    .to_string()
}

/// Reads both the legacy timeout-detach request field and the post-spawn
/// owner checkpoint used by explicit background execution.
pub(crate) fn execution_job_process_group_id(job: &ExecutionJobRecord) -> Option<i32> {
    job.request
        .get("process_group_id")
        .and_then(serde_json::Value::as_i64)
        .or_else(|| {
            job.progress_ref
                .as_deref()
                .and_then(|value| serde_json::from_str::<serde_json::Value>(value).ok())
                .filter(|value| {
                    value.get("kind").and_then(serde_json::Value::as_str)
                        == Some(LOCAL_BACKGROUND_PROCESS_PROGRESS_KIND)
                })
                .and_then(|value| {
                    value
                        .get("process_group_id")
                        .and_then(serde_json::Value::as_i64)
                })
        })
        .and_then(|value| i32::try_from(value).ok())
        .filter(|value| *value > 1)
}

/// Pure restart decision for a durable non-terminal Job.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RestartAction {
    /// No persistence change is required.
    Preserve,
    /// A queued Job has already received a durable cancellation request and
    /// therefore can never be claimed by any worker. Close it atomically as
    /// `cancelled` without fabricating an unstarted claim if a prior attempt
    /// had crossed the side-effect boundary.
    CancelUnclaimed {
        reason: String,
        prior_side_effect_started: bool,
    },
    /// A fenced running -> queued transition is safe because the exact Action
    /// is idempotent and no side-effect boundary was persisted.
    Requeue { reason: String },
    /// Reality is uncertain; close the stale running record as `lost` and let a
    /// later semantic decision choose whether a new Action should be issued.
    MarkLost { reason: String },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RestartPlan {
    pub job_id: String,
    pub expected_revision: u64,
    pub action: RestartAction,
}

pub fn restart_plan(job: &ExecutionJobRecord) -> RestartPlan {
    let action = match job.status {
        ExecutionJobStatus::Queued if job.cancel_requested_at.is_some() => {
            RestartAction::CancelUnclaimed {
                reason: cancel_unclaimed_reason(job),
                prior_side_effect_started: job.side_effect_started_at.is_some(),
            }
        }
        ExecutionJobStatus::Queued | ExecutionJobStatus::WaitingApproval => RestartAction::Preserve,
        ExecutionJobStatus::Running
            if job.cancel_requested_at.is_none()
                && (job.side_effect_started_at.is_none()
                    || job.retry_safety == ExecutionRetrySafety::Idempotent) =>
        {
            RestartAction::Requeue {
                reason: if job.side_effect_started_at.is_none() {
                    "previous worker disappeared before the persisted side-effect boundary; a fenced requeue transition is safe".to_string()
                } else {
                    "previous worker disappeared after the side-effect boundary, but the exact Action is declared idempotent and is safe to replay".to_string()
                },
            }
        }
        ExecutionJobStatus::Running => RestartAction::MarkLost {
            reason: restart_lost_reason(job),
        },
        ExecutionJobStatus::Succeeded
        | ExecutionJobStatus::Failed
        | ExecutionJobStatus::Cancelled
        | ExecutionJobStatus::Lost => RestartAction::Preserve,
    };
    RestartPlan {
        job_id: job.id.clone(),
        expected_revision: job.revision,
        action,
    }
}

/// Startup recovery must distinguish an exclusive local Store from a shared
/// leased Store. In the latter case, a live future lease may belong to another
/// healthy Runtime process and is therefore authoritative evidence to wait.
pub fn startup_recovery_plan(
    job: &ExecutionJobRecord,
    coordination: WorkerCoordinationMode,
    now: chrono::DateTime<chrono::Utc>,
) -> RestartPlan {
    if matches!(
        coordination,
        WorkerCoordinationMode::SharedHostLeases | WorkerCoordinationMode::SharedLeases
    ) && job.status == ExecutionJobStatus::Running
        && job
            .lease_expires_at
            .is_some_and(|expires_at| expires_at > now)
        && !(coordination == WorkerCoordinationMode::SharedHostLeases
            && has_runtime_monitoring_owner(job)
            && runtime_claimant_is_definitely_dead(job.claimed_by.as_deref()))
    {
        return RestartPlan {
            job_id: job.id.clone(),
            expected_revision: job.revision,
            action: RestartAction::Preserve,
        };
    }
    restart_plan(job)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ReconcileCause {
    RuntimeStartup,
    AbandonedRuntimeOwner,
    ExpiredEdgeBackgroundLease,
}

fn recovery_plan(
    job: &ExecutionJobRecord,
    coordination: WorkerCoordinationMode,
    now: chrono::DateTime<chrono::Utc>,
    cause: ReconcileCause,
) -> RestartPlan {
    let mut plan = startup_recovery_plan(job, coordination, now);
    if cause == ReconcileCause::AbandonedRuntimeOwner {
        plan.action = match plan.action {
            RestartAction::Preserve => RestartAction::Preserve,
            action @ RestartAction::CancelUnclaimed { .. } => action,
            RestartAction::Requeue { .. } => RestartAction::Requeue {
                reason: "Runtime worker is absent or its lease expired; the original Job is safe to requeue under its persisted retry policy".to_string(),
            },
            RestartAction::MarkLost { .. } => RestartAction::MarkLost {
                reason: if job.tool_name == "exec/background" {
                    "Background Runtime monitoring owner is absent or its lease expired; the physical process may still exist, but output delivery and terminal outcome are unknown. Inspect the existing process before issuing another Action; automatic replay is forbidden under the persisted cancellation/retry policy".to_string()
                } else {
                    "Runtime worker is absent or its lease expired; the external outcome is unknown and automatic replay is forbidden under the persisted cancellation/retry policy".to_string()
                },
            },
        };
        return plan;
    }
    if cause != ReconcileCause::ExpiredEdgeBackgroundLease {
        return plan;
    }
    plan.action = match plan.action {
        RestartAction::Preserve => RestartAction::Preserve,
        action @ RestartAction::CancelUnclaimed { .. } => action,
        RestartAction::Requeue { .. } => RestartAction::Requeue {
            reason: "Edge background owner lease expired before an irreversible side effect was recorded; fenced parent replay may reclaim the deterministic child Job".to_string(),
        },
        RestartAction::MarkLost { .. } if job.cancel_requested_at.is_some() => {
            RestartAction::MarkLost {
                reason: "Edge background owner lease expired after cancellation was requested, but physical termination was not proven".to_string(),
            }
        }
        RestartAction::MarkLost { .. } => RestartAction::MarkLost {
            reason: "Edge background owner lease expired after the persisted side-effect boundary; physical process outcome is unknown and automatic replay is forbidden".to_string(),
        },
    };
    plan
}

fn cancel_unclaimed_reason(job: &ExecutionJobRecord) -> String {
    job.cancel_reason
        .as_deref()
        .map(str::trim)
        .filter(|reason| !reason.is_empty())
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| {
            "cancellation was requested while the Job was queued and unowned".to_string()
        })
}

fn restart_lost_reason(job: &ExecutionJobRecord) -> String {
    if job.cancel_requested_at.is_some() {
        return "runtime restarted after cancellation was requested, but physical termination was not proven".to_string();
    }
    if job.side_effect_started_at.is_some() {
        return "runtime restarted after the persisted side-effect boundary; external outcome is unknown and automatic replay is forbidden".to_string();
    }
    match job.retry_safety {
        ExecutionRetrySafety::Idempotent => {
            "runtime restarted while the running Job outcome was not durably observed".to_string()
        }
        ExecutionRetrySafety::ReconcileRequired => {
            "runtime restarted with a reconcile-required Job; external state must be inspected before issuing another Action".to_string()
        }
        ExecutionRetrySafety::AtMostOnce => {
            "runtime restarted with an at-most-once Job; automatic replay is forbidden".to_string()
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct RestartReconcileReport {
    pub preserved_job_ids: Vec<String>,
    /// Non-terminal Job rows closed from an already durable immutable result
    /// Event. This repairs the crash window in which the Event commit won but
    /// the Execution Job terminal projection did not.
    pub recovered_receipts: Vec<JobReceipt>,
    pub requeue_receipts: Vec<JobReceipt>,
    pub lost_receipts: Vec<JobReceipt>,
}

/// Persistence-oriented manager for Execution Jobs.
#[derive(Debug, Clone)]
pub struct ExecutionJobManager<S: ?Sized> {
    store: Arc<S>,
    scheduler_kernel: Option<Arc<SchedulerKernel>>,
}

impl<S: ?Sized> ExecutionJobManager<S> {
    pub fn new(store: Arc<S>) -> Self {
        Self {
            store,
            scheduler_kernel: None,
        }
    }

    pub fn with_scheduler_kernel(mut self, scheduler_kernel: Arc<SchedulerKernel>) -> Self {
        self.scheduler_kernel = Some(scheduler_kernel);
        self
    }

    pub fn store(&self) -> &Arc<S> {
        &self.store
    }
}

impl<S> ExecutionJobManager<S>
where
    S: ExecutionJobStore + ?Sized,
{
    /// Idempotently materializes the causal Action.  The Store rejects reuse of
    /// the same identity with different immutable content.
    pub async fn ensure(&self, spec: ExecutionJobSpec) -> ExecutionResult<ExecutionJobRecord> {
        self.store.create_execution_job(spec.into_new_job()?).await
    }

    pub async fn claim(
        &self,
        id: &str,
        expected_revision: u64,
        claim: JobClaim<'_>,
    ) -> ExecutionResult<JobReceipt> {
        let mutation = self
            .store
            .claim_execution_job(
                id,
                expected_revision,
                claim.worker_id,
                claim.claim_token,
                claim.lease_expires_at,
                claim.approval_ref,
            )
            .await?;
        Ok(JobReceipt::from_mutation(JobOperation::Claim, mutation))
    }

    pub async fn heartbeat(
        &self,
        id: &str,
        expected_revision: u64,
        heartbeat: JobHeartbeat<'_>,
    ) -> ExecutionResult<JobReceipt> {
        let mutation = self
            .store
            .heartbeat_execution_job(
                id,
                expected_revision,
                heartbeat.claim_token,
                heartbeat.lease_expires_at,
                heartbeat.side_effect_started_at,
                heartbeat.progress_ref,
            )
            .await?;
        Ok(JobReceipt::from_mutation(JobOperation::Heartbeat, mutation))
    }

    pub async fn requeue(&self, id: &str, expected_revision: u64) -> ExecutionResult<JobReceipt> {
        let mutation = self
            .store
            .requeue_execution_job(id, expected_revision)
            .await?;
        Ok(JobReceipt::from_mutation(JobOperation::Requeue, mutation))
    }

    pub async fn request_cancel(
        &self,
        id: &str,
        expected_revision: u64,
        reason: Option<&str>,
    ) -> ExecutionResult<JobReceipt> {
        let mutation = self
            .store
            .request_cancel_execution_job(id, expected_revision, reason)
            .await?;
        Ok(JobReceipt::from_mutation(
            JobOperation::RequestCancel,
            mutation,
        ))
    }

    pub async fn finish(
        &self,
        id: &str,
        expected_revision: u64,
        claim_token: Option<&str>,
        outcome: JobOutcome,
    ) -> ExecutionResult<JobReceipt> {
        let terminal = outcome.into();
        let mutation = if let Some(kernel) = self.scheduler_kernel.as_ref() {
            commit_execution_job_outcome(
                kernel,
                id,
                expected_revision,
                claim_token,
                terminal,
                None,
                false,
            )
            .await?
        } else {
            self.store
                .finish_execution_job(id, expected_revision, claim_token, terminal)
                .await?
        };
        Ok(JobReceipt::from_mutation(JobOperation::Finish, mutation))
    }

    pub async fn finish_with_event(
        &self,
        id: &str,
        expected_revision: u64,
        claim_token: Option<&str>,
        outcome: JobOutcome,
        event: &Event,
        wake_thread: bool,
    ) -> ExecutionResult<JobReceipt> {
        let terminal = outcome.into();
        let mutation = if let Some(kernel) = self.scheduler_kernel.as_ref() {
            commit_execution_job_outcome(
                kernel,
                id,
                expected_revision,
                claim_token,
                terminal,
                Some(event.clone()),
                wake_thread,
            )
            .await?
        } else {
            self.store
                .finish_execution_job_with_event(
                    id,
                    expected_revision,
                    claim_token,
                    terminal,
                    event,
                    wake_thread,
                )
                .await?
        };
        Ok(JobReceipt::from_mutation(JobOperation::Finish, mutation))
    }

    pub async fn reconcile_observed_result(
        &self,
        id: &str,
        expected_revision: u64,
        outcome: JobOutcome,
        event: &Event,
        wake_thread: bool,
    ) -> ExecutionResult<JobReceipt> {
        let mutation = self
            .store
            .reconcile_execution_job_from_event(
                id,
                expected_revision,
                outcome.into(),
                event,
                wake_thread,
            )
            .await?;
        Ok(JobReceipt::from_mutation(
            JobOperation::ReconcileObservedResult,
            mutation,
        ))
    }

    /// Reconciles non-terminal Jobs when one Runtime process starts.
    ///
    /// An exclusive Store knows every previously running worker disappeared.
    /// A shared Store may still have healthy peers, so only expired/unleased
    /// running Jobs cross the recovery boundary. Queued and approval-waiting
    /// Jobs remain durable in both modes.
    pub async fn reconcile_startup<E: EventStore + ?Sized>(
        &self,
        coordination: WorkerCoordinationMode,
        events: &E,
        action_groups: Option<&dyn ActionGroupStore>,
    ) -> ExecutionResult<RestartReconcileReport> {
        let jobs = self
            .store
            .list_execution_jobs(ExecutionJobFilter::default())
            .await?;
        let now = chrono::Utc::now();

        self.reconcile_jobs(
            jobs,
            coordination,
            events,
            action_groups,
            now,
            ReconcileCause::RuntimeStartup,
        )
        .await
    }

    /// Reconciles only Edge-owned background children whose durable owner
    /// lease has expired. Startup recovery cannot close these Jobs while the
    /// central Runtime remains healthy, so this method is safe to call from
    /// the ordinary Edge reconciliation loop.
    pub async fn reconcile_expired_edge_background_jobs<E: EventStore + ?Sized>(
        &self,
        coordination: WorkerCoordinationMode,
        events: &E,
        action_groups: Option<&dyn ActionGroupStore>,
        now: chrono::DateTime<chrono::Utc>,
    ) -> ExecutionResult<RestartReconcileReport> {
        let jobs = self
            .store
            .list_execution_jobs(ExecutionJobFilter {
                tool_name: Some("exec/background".to_string()),
                status: Some(ExecutionJobStatus::Running),
                include_terminal: false,
                newest_first: false,
                ..Default::default()
            })
            .await?
            .into_iter()
            .filter(|job| {
                job.request
                    .get("owner_kind")
                    .and_then(serde_json::Value::as_str)
                    == Some("edge_worker")
            })
            .filter(|job| {
                job.lease_expires_at
                    .is_none_or(|expires_at| expires_at <= now)
            })
            .collect::<Vec<_>>();

        self.reconcile_jobs(
            jobs,
            coordination,
            events,
            action_groups,
            now,
            ReconcileCause::ExpiredEdgeBackgroundLease,
        )
        .await
    }

    /// Startup may have preserved a future lease owned by a peer which later
    /// exits. Do not leave its callers waiting forever. This only selects
    /// Runtime monitoring owners, including detached local background Jobs,
    /// never Edge owners. Losing a monitor does not prove that its process
    /// exited: preserve retry safety and publish uncertainty, not a replay or
    /// physical termination. Receipts use the same revision fences as startup.
    pub async fn reconcile_abandoned_runtime_jobs<E: EventStore + ?Sized>(
        &self,
        coordination: WorkerCoordinationMode,
        events: &E,
        action_groups: Option<&dyn ActionGroupStore>,
        now: chrono::DateTime<chrono::Utc>,
    ) -> ExecutionResult<RestartReconcileReport> {
        let mut jobs = self
            .store
            .list_execution_jobs(ExecutionJobFilter {
                status: Some(ExecutionJobStatus::Running),
                ..Default::default()
            })
            .await?
            .into_iter()
            .filter(|job| {
                has_runtime_monitoring_owner(job)
                    && (job.lease_expires_at.is_none_or(|expires| expires <= now)
                        || (coordination == WorkerCoordinationMode::SharedHostLeases
                            && runtime_claimant_is_definitely_dead(job.claimed_by.as_deref())))
            })
            .collect::<Vec<_>>();
        let cancel_grace_before = now - chrono::Duration::seconds(5);
        let cancelled_queued = self
            .store
            .list_execution_jobs(ExecutionJobFilter {
                status: Some(ExecutionJobStatus::Queued),
                include_terminal: false,
                newest_first: false,
                limit: Some(64),
                ..Default::default()
            })
            .await?
            .into_iter()
            .filter(|job| {
                job.cancel_requested_at
                    .is_some_and(|requested_at| requested_at <= cancel_grace_before)
            });
        jobs.extend(cancelled_queued);
        self.reconcile_jobs(
            jobs,
            coordination,
            events,
            action_groups,
            now,
            ReconcileCause::AbandonedRuntimeOwner,
        )
        .await
    }

    async fn reconcile_jobs<E: EventStore + ?Sized>(
        &self,
        jobs: Vec<ExecutionJobRecord>,
        coordination: WorkerCoordinationMode,
        events: &E,
        action_groups: Option<&dyn ActionGroupStore>,
        now: chrono::DateTime<chrono::Utc>,
        cause: ReconcileCause,
    ) -> ExecutionResult<RestartReconcileReport> {
        let mut report = RestartReconcileReport::default();

        for job in jobs {
            let action_group_id = action_group_id_for_job(action_groups, &job).await?;
            let direct_wake = direct_thread_wake_for_job(&job, action_group_id.as_deref())?;
            if let Some(event) = durable_result_event_for_job(events, &job).await? {
                let outcome = observed_job_outcome(&event);
                let wake_policy = event
                    .payload
                    .get("wake_policy")
                    .and_then(serde_json::Value::as_str);
                let wake_thread =
                    direct_wake && !matches!(wake_policy, Some("none" | "delegation_result"));
                let receipt = self
                    .reconcile_observed_result(&job.id, job.revision, outcome, &event, wake_thread)
                    .await?;
                match &receipt {
                    JobReceipt::Applied { .. } | JobReceipt::Existing { .. } => {
                        report.recovered_receipts.push(receipt);
                        continue;
                    }
                    JobReceipt::Conflict { current, .. } if current.status.is_terminal() => {
                        report.preserved_job_ids.push(current.id.clone());
                        continue;
                    }
                    JobReceipt::Rejected {
                        current, reason, ..
                    } => {
                        return Err(format!(
                            "Execution Job '{}' has persisted result Event '{}', but startup recovery was rejected ({}): {}",
                            current.id,
                            event.id,
                            current.status.as_str(),
                            reason
                        )
                        .into());
                    }
                    JobReceipt::Conflict { current, .. } => {
                        return Err(format!(
                            "Execution Job '{}' hit a revision conflict while recovering from persisted result Event '{}' (current r{} / {})",
                            current.id,
                            event.id,
                            current.revision,
                            current.status.as_str()
                        )
                        .into());
                    }
                    JobReceipt::NotFound { .. } => continue,
                }
            }
            if same_host_cancelled_background_exit_is_proven(&job, coordination) {
                let reason = "cancellation was requested and the owning host confirms that the managed process group no longer exists";
                let event = restart_cancelled_background_event(&job, reason);
                let result_refs = job
                    .request
                    .get("artifact_path")
                    .and_then(serde_json::Value::as_str)
                    .map(ToOwned::to_owned)
                    .into_iter()
                    .collect::<Vec<_>>();
                let receipt = self
                    .finish_with_event(
                        &job.id,
                        job.revision,
                        None,
                        JobOutcome::Cancelled {
                            result_event_id: Some(event.id.clone()),
                            result_refs,
                            reason: Some(reason.to_string()),
                            exit_code: None,
                        },
                        &event,
                        false,
                    )
                    .await?;
                match &receipt {
                    JobReceipt::Applied { .. } | JobReceipt::Existing { .. } => {
                        report.recovered_receipts.push(receipt);
                        continue;
                    }
                    JobReceipt::Conflict { current, .. } if current.status.is_terminal() => {
                        report.preserved_job_ids.push(current.id.clone());
                        continue;
                    }
                    JobReceipt::Rejected {
                        current, reason, ..
                    } => {
                        return Err(format!(
                            "Execution Job '{}' has no remaining local process group, but cancelled recovery was rejected ({}): {}",
                            current.id,
                            current.status.as_str(),
                            reason
                        )
                        .into());
                    }
                    JobReceipt::Conflict { current, .. } => {
                        return Err(format!(
                            "Execution Job '{}' has no remaining local process group, but cancelled recovery hit a revision conflict (current r{} / {})",
                            current.id,
                            current.revision,
                            current.status.as_str()
                        )
                        .into());
                    }
                    JobReceipt::NotFound { .. } => continue,
                }
            }
            let plan = recovery_plan(&job, coordination, now, cause);
            match &plan.action {
                RestartAction::Preserve => report.preserved_job_ids.push(job.id),
                RestartAction::CancelUnclaimed {
                    reason,
                    prior_side_effect_started,
                } => {
                    let (event, result_refs) = if job.tool_name == "exec/background" {
                        let refs = job
                            .request
                            .get("artifact_path")
                            .and_then(serde_json::Value::as_str)
                            .map(ToOwned::to_owned)
                            .into_iter()
                            .collect::<Vec<_>>();
                        (restart_cancelled_background_event(&job, reason), refs)
                    } else {
                        (
                            restart_cancelled_unclaimed_event(
                                &job,
                                reason,
                                *prior_side_effect_started,
                                action_group_id.as_deref(),
                            ),
                            Vec::new(),
                        )
                    };
                    let receipt = self
                        .finish_with_event(
                            &job.id,
                            job.revision,
                            None,
                            JobOutcome::Cancelled {
                                result_event_id: Some(event.id.clone()),
                                result_refs,
                                reason: Some(reason.clone()),
                                exit_code: None,
                            },
                            &event,
                            false,
                        )
                        .await?;
                    match &receipt {
                        JobReceipt::Applied { .. } => {
                            report.recovered_receipts.push(receipt);
                        }
                        JobReceipt::Existing { job, .. } => {
                            report.preserved_job_ids.push(job.id.clone());
                        }
                        JobReceipt::Conflict { current, .. }
                        | JobReceipt::Rejected { current, .. } => {
                            report.preserved_job_ids.push(current.id.clone());
                        }
                        JobReceipt::NotFound { .. } => {}
                    }
                }
                RestartAction::Requeue { .. } => {
                    let receipt = self.requeue(&job.id, job.revision).await?;
                    match &receipt {
                        JobReceipt::Applied { .. } | JobReceipt::Existing { .. } => {
                            report.requeue_receipts.push(receipt);
                        }
                        JobReceipt::Conflict { current, .. }
                        | JobReceipt::Rejected { current, .. } => {
                            // A concurrent heartbeat or terminal commit won
                            // the revision fence. Preserve that newer fact and
                            // let a later cycle reassess it if still needed.
                            report.preserved_job_ids.push(current.id.clone());
                        }
                        JobReceipt::NotFound { .. } => {}
                    }
                }
                RestartAction::MarkLost { reason } => {
                    let wake_thread = direct_wake;
                    let event =
                        restart_lost_event(&job, reason, action_group_id.as_deref(), wake_thread);
                    let mutation = self
                        .store
                        .finish_execution_job_with_event(
                            &job.id,
                            job.revision,
                            None,
                            JobOutcome::Lost {
                                result_event_id: Some(event.id.clone()),
                                reason: reason.clone(),
                            }
                            .into(),
                            &event,
                            wake_thread,
                        )
                        .await?;
                    let receipt = JobReceipt::from_mutation(JobOperation::ReconcileLost, mutation);
                    match &receipt {
                        JobReceipt::Applied { .. } | JobReceipt::Existing { .. } => {
                            report.lost_receipts.push(receipt);
                        }
                        JobReceipt::Conflict { current, .. }
                        | JobReceipt::Rejected { current, .. } => {
                            // In particular, a just-in-time Edge heartbeat
                            // must beat a stale lease snapshot.
                            report.preserved_job_ids.push(current.id.clone());
                        }
                        JobReceipt::NotFound { .. } => {}
                    }
                }
            }
        }

        Ok(report)
    }
}

fn direct_thread_wake_for_job(
    job: &ExecutionJobRecord,
    action_group_id: Option<&str>,
) -> ExecutionResult<bool> {
    if action_group_id.is_some()
        || job.tool_name == crate::artifact::ARTIFACT_TRANSFER_TOOL_NAME
        || job.tool_name == "exec/background"
    {
        return Ok(false);
    }
    match job.request.get("_morphz_wake_thread") {
        Some(serde_json::Value::Bool(value)) => Ok(*value),
        Some(_) => Err(format!(
            "Execution Job '{}' has a non-boolean _morphz_wake_thread",
            job.id
        )
        .into()),
        // Legacy ordinary physical Jobs predate the explicit join marker.
        // Their only supported non-direct routes had stable dedicated tool
        // names handled above; preserve the old standalone continuation.
        None => Ok(true),
    }
}

/// SQLite workers share one physical host, so the operating system can close
/// the restart gap for a cancelled managed process without waiting for a stale
/// database lease. Distributed stores deliberately skip this probe: a local
/// `ESRCH` says nothing about a process owned by another machine.
fn same_host_cancelled_background_exit_is_proven(
    job: &ExecutionJobRecord,
    coordination: WorkerCoordinationMode,
) -> bool {
    if coordination != WorkerCoordinationMode::SharedHostLeases
        || job.status != ExecutionJobStatus::Running
        || job.cancel_requested_at.is_none()
        || job.tool_name != "exec/background"
    {
        return false;
    }
    let Some(process_group_id) = execution_job_process_group_id(job) else {
        return false;
    };
    matches!(local_process_tree_exists(process_group_id), Ok(false))
}

/// Inspect the durable process-tree owner used by a managed local exec.
///
/// Unix persists a process-group ID, while Windows persists the Morphz sandbox
/// runner PID whose Job Object owns the descendants. Unknown inspection errors
/// stay fail-closed: only an operating-system proof of absence returns `false`.
#[cfg(unix)]
pub(crate) fn local_process_tree_exists(process_group_id: i32) -> Result<bool, String> {
    match nix::sys::signal::killpg(nix::unistd::Pid::from_raw(process_group_id), None) {
        Ok(()) | Err(nix::errno::Errno::EPERM) => Ok(true),
        Err(nix::errno::Errno::ESRCH) => Ok(false),
        Err(error) => Err(format!(
            "failed to inspect managed process group {process_group_id}: {error}"
        )),
    }
}

#[cfg(windows)]
pub(crate) fn local_process_tree_exists(process_id: i32) -> Result<bool, String> {
    windows_process_exists(process_id)
}

/// Only a proven-absent PID permits early takeover in a same-host Store.
/// Unknown identities, PID reuse, other Runtime instances in this process,
/// access-denied and inspection failures must all retain the lease fence.
pub(crate) fn runtime_claimant_is_definitely_dead(claimed_by: Option<&str>) -> bool {
    let Some(raw) = claimed_by.and_then(|owner| {
        owner
            .strip_prefix("runtime:")
            .or_else(|| owner.strip_prefix("background-runtime:"))
    }) else {
        return false;
    };
    let Ok(pid) = raw.split(':').next().unwrap_or(raw).parse::<i32>() else {
        return false;
    };
    pid > 0
        && pid != i32::try_from(std::process::id()).unwrap_or(-1)
        && matches!(local_process_id_exists(pid), Ok(false))
}

fn has_runtime_monitoring_owner(job: &ExecutionJobRecord) -> bool {
    job.claimed_by.as_deref().is_some_and(|owner| {
        owner.starts_with("runtime:")
            || (owner.starts_with("background-runtime:")
                && job.tool_name == "exec/background"
                && job
                    .request
                    .get("owner_kind")
                    .and_then(serde_json::Value::as_str)
                    != Some("edge_worker"))
    })
}

/// Inspect an ordinary local process owner such as a Runtime claimant.
#[cfg(unix)]
pub(crate) fn local_process_id_exists(process_id: i32) -> Result<bool, String> {
    match nix::sys::signal::kill(nix::unistd::Pid::from_raw(process_id), None) {
        Ok(()) | Err(nix::errno::Errno::EPERM) => Ok(true),
        Err(nix::errno::Errno::ESRCH) => Ok(false),
        Err(error) => Err(format!(
            "failed to inspect local process {process_id}: {error}"
        )),
    }
}

#[cfg(windows)]
pub(crate) fn local_process_id_exists(process_id: i32) -> Result<bool, String> {
    windows_process_exists(process_id)
}

#[cfg(windows)]
fn windows_process_exists(process_id: i32) -> Result<bool, String> {
    use windows_sys::Win32::Foundation::{
        CloseHandle, GetLastError, ERROR_ACCESS_DENIED, ERROR_INVALID_PARAMETER, WAIT_FAILED,
        WAIT_OBJECT_0, WAIT_TIMEOUT,
    };
    use windows_sys::Win32::System::Threading::{OpenProcess, WaitForSingleObject};

    let process_id = u32::try_from(process_id)
        .map_err(|_| format!("managed Windows process ID {process_id} is invalid"))?;
    const SYNCHRONIZE_PROCESS: u32 = 0x0010_0000;
    let handle = unsafe { OpenProcess(SYNCHRONIZE_PROCESS, 0, process_id) };
    if handle == 0 {
        let error = unsafe { GetLastError() };
        return match error {
            ERROR_INVALID_PARAMETER => Ok(false),
            // An access-denied handle is still proof that the PID currently
            // names a process; it is not proof that the owner exited.
            ERROR_ACCESS_DENIED => Ok(true),
            _ => Err(format!(
                "failed to inspect managed Windows process {process_id}: OS error {error}"
            )),
        };
    }
    let wait = unsafe { WaitForSingleObject(handle, 0) };
    let wait_error = (wait == WAIT_FAILED).then(|| unsafe { GetLastError() });
    unsafe {
        CloseHandle(handle);
    }
    match wait {
        WAIT_TIMEOUT => Ok(true),
        WAIT_OBJECT_0 => Ok(false),
        _ => Err(format!(
            "failed to wait on managed Windows process {process_id}: OS error {}",
            wait_error.unwrap_or_default()
        )),
    }
}

async fn action_group_id_for_job(
    groups: Option<&dyn ActionGroupStore>,
    job: &ExecutionJobRecord,
) -> ExecutionResult<Option<String>> {
    if let Some(group_id) = job
        .request
        .get("_morphz_action_group_id")
        .and_then(serde_json::Value::as_str)
    {
        if group_id.trim().is_empty() {
            return Err(
                format!("Execution Job '{}' has an empty Action Group route", job.id).into(),
            );
        }
        return Ok(Some(group_id.to_string()));
    }
    let Some(groups) = groups else {
        return Ok(None);
    };
    let candidates = groups
        .list_action_groups(ActionGroupFilter {
            activation_id: Some(job.activation_id.clone()),
            include_terminal: true,
            ..Default::default()
        })
        .await?;
    let mut matches = Vec::new();
    for group in candidates {
        if groups
            .list_action_group_members(&group.id)
            .await?
            .iter()
            .any(|member| {
                member.execution_job_id.as_deref() == Some(job.id.as_str())
                    || (member.execution_job_id.is_none()
                        && member.tool_call_id == job.tool_call_id
                        && member.tool_name == job.tool_name)
            })
        {
            matches.push(group.id);
        }
    }
    match matches.as_slice() {
        [] => Ok(None),
        [group_id] => Ok(Some(group_id.clone())),
        _ => Err(format!(
            "Execution Job '{}' matched multiple Action Groups: {}",
            job.id,
            matches.join(", ")
        )
        .into()),
    }
}

async fn commit_execution_job_outcome(
    kernel: &SchedulerKernel,
    id: &str,
    expected_revision: u64,
    claim_token: Option<&str>,
    outcome: ExecutionJobTerminal,
    event: Option<Event>,
    wake_thread: bool,
) -> ExecutionResult<ExecutionJobMutation> {
    let result = kernel
        .execute(crate::controllers::ExecutionController::commit_job_outcome(
            id,
            expected_revision,
            claim_token,
            outcome,
            event,
            wake_thread,
            "Execution-Job-Manager",
        ))
        .await?;
    match result {
        KernelResult::ExecutionJobOutcomeCommitted(mutation) => Ok(mutation),
        other => {
            Err(format!("Execution Job Kernel returned an unexpected result: {other:?}").into())
        }
    }
}

async fn durable_result_event_for_job<E: EventStore + ?Sized>(
    events: &E,
    job: &ExecutionJobRecord,
) -> ExecutionResult<Option<Event>> {
    if job.status.is_terminal() {
        return Ok(None);
    }
    let event_id = format!("output_{}_{}", job.activation_id, job.tool_call_id);
    let mut matches = events
        .query(QueryFilter {
            event_id: Some(event_id.clone()),
            ..Default::default()
        })
        .await?;
    if matches.is_empty() {
        return Ok(None);
    }
    if matches.len() != 1 {
        return Err(format!(
            "Execution Job '{}' has an invalid number of deterministic result Events for '{}': {}",
            job.id,
            event_id,
            matches.len()
        )
        .into());
    }
    let event = matches.remove(0);
    let payload_str = |key: &str| event.payload.get(key).and_then(serde_json::Value::as_str);
    let identity_matches = event.event_type == TYPE_TOOL_OUTPUT
        && event.topic == "chat/tool_output"
        && payload_str("context_id") == Some(job.context_id.as_str())
        && payload_str("session_id") == Some(job.session_id.as_str())
        && payload_str("activation_id") == Some(job.activation_id.as_str())
        && payload_str("thread_id") == Some(job.thread_id.as_str())
        && payload_str("tool_call_id") == Some(job.tool_call_id.as_str())
        && payload_str("tool_name") == Some(job.tool_name.as_str());
    if !identity_matches {
        return Err(format!(
            "deterministic result Event '{}' of Execution Job '{}' has a mismatched causal identity; speculative recovery is refused",
            event.id, job.id
        )
        .into());
    }
    Ok(Some(event))
}

fn observed_job_outcome(event: &Event) -> JobOutcome {
    let status = event
        .payload
        .get("tool_status")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("error");
    let text = event
        .payload
        .get("text")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("Tool result Event did not provide text")
        .to_string();
    let exit_code = event
        .payload
        .get("exit_code")
        .and_then(serde_json::Value::as_i64)
        .and_then(|value| i32::try_from(value).ok());
    let result_refs = event
        .payload
        .get("artifact_path")
        .and_then(serde_json::Value::as_str)
        .map(|value| vec![value.to_string()])
        .unwrap_or_default();
    match status {
        "success" | "succeeded" | "guarded" => JobOutcome::Succeeded {
            result_event_id: Some(event.id.clone()),
            result_refs,
            exit_code,
        },
        "cancelled" => JobOutcome::Cancelled {
            result_event_id: Some(event.id.clone()),
            result_refs,
            reason: Some(text),
            exit_code,
        },
        "lost" => JobOutcome::Lost {
            result_event_id: Some(event.id.clone()),
            reason: text,
        },
        _ => JobOutcome::Failed {
            result_event_id: Some(event.id.clone()),
            result_refs,
            error: text,
            exit_code,
        },
    }
}

fn restart_lost_event(
    job: &ExecutionJobRecord,
    reason: &str,
    action_group_id: Option<&str>,
    wake_thread: bool,
) -> Event {
    let mut payload = serde_json::Map::from_iter([
        ("context_id".to_string(), serde_json::json!(job.context_id)),
        ("session_id".to_string(), serde_json::json!(job.session_id)),
        (
            "attempt_id".to_string(),
            serde_json::json!(job.activation_id),
        ),
        (
            "activation_id".to_string(),
            serde_json::json!(job.activation_id),
        ),
        ("thread_id".to_string(), serde_json::json!(job.thread_id)),
        (
            "tool_call_id".to_string(),
            serde_json::json!(job.tool_call_id),
        ),
        ("caused_by".to_string(), serde_json::json!(job.tool_call_id)),
        ("tool_name".to_string(), serde_json::json!(job.tool_name)),
        ("tool_status".to_string(), serde_json::json!("lost")),
        (
            "wake_policy".to_string(),
            serde_json::json!(if wake_thread { "immediate" } else { "none" }),
        ),
        ("output_empty".to_string(), serde_json::json!(false)),
        ("text".to_string(), serde_json::json!(reason)),
    ]);
    if let Some(group_id) = action_group_id {
        payload.insert("action_group_id".to_string(), serde_json::json!(group_id));
    }
    Event::new(
        format!("output_{}_{}", job.activation_id, job.tool_call_id),
        "Runtime-ExecutionReconciler".to_string(),
        TYPE_TOOL_OUTPUT.to_string(),
        "chat/tool_output".to_string(),
        payload,
    )
}

fn restart_cancelled_unclaimed_event(
    job: &ExecutionJobRecord,
    reason: &str,
    prior_side_effect_started: bool,
    action_group_id: Option<&str>,
) -> Event {
    let text = if prior_side_effect_started {
        format!(
            "Physical Action was cancelled while queued after a prior attempt had crossed the side-effect boundary; no replay was started and the prior attempt's external outcome may not have been observed: {reason}"
        )
    } else {
        format!(
            "Physical Action was cancelled before side effects began and was not executed: {reason}"
        )
    };
    let mut payload = serde_json::Map::from_iter([
        ("context_id".to_string(), serde_json::json!(job.context_id)),
        ("session_id".to_string(), serde_json::json!(job.session_id)),
        (
            "attempt_id".to_string(),
            serde_json::json!(job.activation_id),
        ),
        (
            "activation_id".to_string(),
            serde_json::json!(job.activation_id),
        ),
        ("thread_id".to_string(), serde_json::json!(job.thread_id)),
        (
            "tool_call_id".to_string(),
            serde_json::json!(job.tool_call_id),
        ),
        ("caused_by".to_string(), serde_json::json!(job.tool_call_id)),
        ("tool_name".to_string(), serde_json::json!(job.tool_name)),
        ("target_id".to_string(), serde_json::json!(job.target_id)),
        ("tool_status".to_string(), serde_json::json!("cancelled")),
        ("wake_policy".to_string(), serde_json::json!("none")),
        ("output_empty".to_string(), serde_json::json!(false)),
        ("text".to_string(), serde_json::json!(text)),
    ]);
    if prior_side_effect_started {
        if let Some(started_at) = job.side_effect_started_at {
            payload.insert(
                "prior_side_effect_started_at".to_string(),
                serde_json::json!(started_at.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true)),
            );
        }
    } else {
        payload.insert("executed".to_string(), serde_json::json!(false));
    }
    if let Some(principal_id) = &job.initiating_principal_id {
        payload.insert("principal_id".to_string(), serde_json::json!(principal_id));
    }
    if let Some(group_id) = action_group_id {
        payload.insert("action_group_id".to_string(), serde_json::json!(group_id));
    }
    let mut event = Event::new(
        format!("output_cancelled_{}", job.id),
        "Runtime-ExecutionReconciler".to_string(),
        TYPE_TOOL_OUTPUT.to_string(),
        "chat/tool_output".to_string(),
        payload,
    );
    event.timestamp = job.cancel_requested_at.unwrap_or(job.updated_at);
    event
}

fn restart_cancelled_background_event(job: &ExecutionJobRecord, reason: &str) -> Event {
    let mut payload = serde_json::Map::from_iter([
        ("context_id".to_string(), serde_json::json!(job.context_id)),
        ("session_id".to_string(), serde_json::json!(job.session_id)),
        (
            "attempt_id".to_string(),
            serde_json::json!(job.activation_id),
        ),
        (
            "activation_id".to_string(),
            serde_json::json!(job.activation_id),
        ),
        ("thread_id".to_string(), serde_json::json!(job.thread_id)),
        (
            "tool_call_id".to_string(),
            serde_json::json!(job.tool_call_id),
        ),
        ("caused_by".to_string(), serde_json::json!(job.tool_call_id)),
        ("tool_name".to_string(), serde_json::json!(job.tool_name)),
        ("tool_status".to_string(), serde_json::json!("cancelled")),
        ("wake_policy".to_string(), serde_json::json!("none")),
        ("output_empty".to_string(), serde_json::json!(false)),
        ("task_id".to_string(), serde_json::json!(job.id)),
        ("task_status".to_string(), serde_json::json!("cancelled")),
        ("process_status".to_string(), serde_json::json!("cancelled")),
        ("text".to_string(), serde_json::json!(reason)),
    ]);
    if let Some(effective_boundary) = job.request.get("effective_boundary") {
        payload.insert("effective_boundary".to_string(), effective_boundary.clone());
    }
    if let Some(artifact_path) = job.request.get("artifact_path") {
        payload.insert("artifact_path".to_string(), artifact_path.clone());
    }
    let mut event = Event::new(
        format!("background_output_{}", job.id),
        "Runtime-ExecutionReconciler".to_string(),
        TYPE_TOOL_OUTPUT.to_string(),
        "chat/tool_output".to_string(),
        payload,
    );
    if let Some(ts) = job.cancel_requested_at {
        event.timestamp = ts;
    }
    event
}

#[cfg(test)]
mod tests {
    use chrono::{TimeZone, Utc};
    use serde_json::json;

    use super::*;

    fn sample_job(status: ExecutionJobStatus, safety: ExecutionRetrySafety) -> ExecutionJobRecord {
        let now = Utc
            .with_ymd_and_hms(2026, 7, 17, 8, 0, 0)
            .single()
            .expect("valid timestamp");
        ExecutionJobRecord {
            id: "job_1".to_string(),
            revision: 3,
            activation_id: "activation_1".to_string(),
            thread_id: "thread_1".to_string(),
            agent_id: "agent_1".to_string(),
            context_id: "context_1".to_string(),
            session_id: "session_1".to_string(),
            initiating_principal_id: None,
            target_id: crate::execution_target::DEFAULT_EXECUTION_TARGET_ID.to_string(),
            tool_call_id: "call_1".to_string(),
            tool_name: "exec".to_string(),
            request: json!({"command": "true"}),
            status,
            retry_safety: safety,
            claimed_by: None,
            claim_token: None,
            lease_expires_at: None,
            heartbeat_at: None,
            approval_ref: None,
            side_effect_started_at: None,
            cancel_requested_at: None,
            cancel_reason: None,
            progress_ref: None,
            checkpoint_generation: None,
            checkpoint_due_at: None,
            result_event_id: None,
            result_refs: Vec::new(),
            error: None,
            exit_code: None,
            created_at: now,
            started_at: None,
            updated_at: now,
            finished_at: None,
        }
    }

    #[test]
    fn deterministic_id_is_stable_and_tuple_unambiguous() {
        let first = deterministic_job_id("ab", "c").expect("valid identity");
        assert_eq!(
            first,
            deterministic_job_id("ab", "c").expect("valid identity")
        );
        assert_ne!(
            first,
            deterministic_job_id("a", "bc").expect("valid identity")
        );
        assert!(first.starts_with("job_"));
        assert_eq!(first.len(), 4 + 64);
    }

    #[test]
    fn deterministic_id_rejects_empty_causal_parts() {
        assert!(deterministic_job_id(" ", "call").is_err());
        assert!(deterministic_job_id("activation", "").is_err());
    }

    #[test]
    fn queued_and_waiting_approval_survive_restart_unchanged() {
        for status in [
            ExecutionJobStatus::Queued,
            ExecutionJobStatus::WaitingApproval,
        ] {
            assert_eq!(
                restart_plan(&sample_job(status, ExecutionRetrySafety::AtMostOnce)).action,
                RestartAction::Preserve
            );
        }
    }

    #[test]
    fn cancel_requested_queued_job_closes_unclaimed_across_all_coordination_modes() {
        let now = Utc::now();
        for side_effect_started in [false, true] {
            let mut job = sample_job(
                ExecutionJobStatus::Queued,
                ExecutionRetrySafety::Idempotent,
            );
            job.cancel_requested_at = Some(now);
            job.cancel_reason = Some("activation failed".to_string());
            if side_effect_started {
                job.side_effect_started_at = Some(now - chrono::Duration::seconds(10));
            }
            for mode in [
                WorkerCoordinationMode::ExclusiveProcess,
                WorkerCoordinationMode::SharedHostLeases,
                WorkerCoordinationMode::SharedLeases,
            ] {
                assert_eq!(
                    startup_recovery_plan(&job, mode, now).action,
                    RestartAction::CancelUnclaimed {
                        reason: "activation failed".to_string(),
                        prior_side_effect_started: side_effect_started,
                    }
                );
            }
            let event = restart_cancelled_unclaimed_event(
                &job,
                "activation failed",
                side_effect_started,
                None,
            );
            assert_eq!(event.id, format!("output_cancelled_{}", job.id));
            assert_eq!(event.payload["tool_status"], "cancelled");
            assert_eq!(event.payload["wake_policy"], "none");
            if side_effect_started {
                assert!(
                    !event.payload.contains_key("executed"),
                    "prior side-effect job must never claim executed=false"
                );
                assert!(event.payload.contains_key("prior_side_effect_started_at"));
            } else {
                assert_eq!(event.payload["executed"], false);
                assert!(!event.payload.contains_key("prior_side_effect_started_at"));
            }
        }
    }

    #[test]
    fn cancel_requested_waiting_approval_stays_preserved_in_pure_restart_plan() {
        let now = Utc::now();
        for side_effect_started in [false, true] {
            let mut job = sample_job(
                ExecutionJobStatus::WaitingApproval,
                ExecutionRetrySafety::Idempotent,
            );
            job.cancel_requested_at = Some(now);
            if side_effect_started {
                job.side_effect_started_at = Some(now);
            }
            assert_eq!(
                restart_plan(&job).action,
                RestartAction::Preserve,
                "WaitingApproval requires approval-store coordination and Edge escalation safety"
            );
        }
    }

    #[test]
    fn clean_idempotent_running_job_requires_real_requeue_transition() {
        let plan = restart_plan(&sample_job(
            ExecutionJobStatus::Running,
            ExecutionRetrySafety::Idempotent,
        ));
        assert!(matches!(plan.action, RestartAction::Requeue { .. }));
    }

    #[test]
    fn idempotent_job_replays_after_side_effect_boundary() {
        let mut job = sample_job(
            ExecutionJobStatus::Running,
            ExecutionRetrySafety::Idempotent,
        );
        job.side_effect_started_at = Some(job.updated_at);
        assert!(matches!(
            restart_plan(&job).action,
            RestartAction::Requeue { .. }
        ));
    }

    #[test]
    fn every_uncancelled_job_replays_before_recorded_boundary() {
        for safety in [
            ExecutionRetrySafety::ReconcileRequired,
            ExecutionRetrySafety::AtMostOnce,
        ] {
            assert!(matches!(
                restart_plan(&sample_job(ExecutionJobStatus::Running, safety)).action,
                RestartAction::Requeue { .. }
            ));
        }
    }

    #[test]
    fn non_idempotent_job_is_lost_after_recorded_boundary() {
        for safety in [
            ExecutionRetrySafety::ReconcileRequired,
            ExecutionRetrySafety::AtMostOnce,
        ] {
            let mut job = sample_job(ExecutionJobStatus::Running, safety);
            job.side_effect_started_at = Some(job.updated_at);
            assert!(matches!(
                restart_plan(&job).action,
                RestartAction::MarkLost { .. }
            ));
        }
    }

    #[test]
    fn cancel_requested_running_job_is_not_replayed() {
        let mut job = sample_job(
            ExecutionJobStatus::Running,
            ExecutionRetrySafety::Idempotent,
        );
        job.cancel_requested_at = Some(job.updated_at);
        assert!(matches!(
            restart_plan(&job).action,
            RestartAction::MarkLost { .. }
        ));
    }

    #[test]
    fn same_host_dead_runtime_does_not_keep_a_future_job_lease_alive() {
        let now = Utc::now();
        let mut job = sample_job(
            ExecutionJobStatus::Running,
            ExecutionRetrySafety::Idempotent,
        );
        job.claimed_by = Some(format!("runtime:{}:old-instance:0", i32::MAX));
        job.lease_expires_at = Some(now + chrono::Duration::seconds(90));
        job.side_effect_started_at = Some(now);
        assert!(matches!(
            startup_recovery_plan(&job, WorkerCoordinationMode::SharedHostLeases, now).action,
            RestartAction::Requeue { .. }
        ));
        // The same numeric PID is not local ownership evidence in PostgreSQL.
        assert_eq!(
            startup_recovery_plan(&job, WorkerCoordinationMode::SharedLeases, now).action,
            RestartAction::Preserve
        );
        job.retry_safety = ExecutionRetrySafety::AtMostOnce;
        assert!(matches!(
            startup_recovery_plan(&job, WorkerCoordinationMode::SharedHostLeases, now).action,
            RestartAction::MarkLost { .. }
        ));
        job.retry_safety = ExecutionRetrySafety::Idempotent;
        job.cancel_requested_at = Some(now);
        assert!(matches!(
            startup_recovery_plan(&job, WorkerCoordinationMode::SharedHostLeases, now).action,
            RestartAction::MarkLost { .. }
        ));
    }
    #[test]
    fn local_recovery_never_steals_live_or_unidentified_runtime_owners() {
        let now = Utc::now();
        let mut job = sample_job(
            ExecutionJobStatus::Running,
            ExecutionRetrySafety::Idempotent,
        );
        job.lease_expires_at = Some(now + chrono::Duration::seconds(90));
        for owner in [
            None,
            Some("runtime:unknown".into()),
            Some("runtime:-1".into()),
            Some("runtime:0".into()),
            Some(format!("runtime:{}:other-instance:0", std::process::id())),
            Some(format!("edge:{}", i32::MAX)),
        ] {
            job.claimed_by = owner;
            assert!(!runtime_claimant_is_definitely_dead(
                job.claimed_by.as_deref()
            ));
            assert_eq!(
                startup_recovery_plan(&job, WorkerCoordinationMode::SharedHostLeases, now).action,
                RestartAction::Preserve
            );
        }
    }
    #[test]
    fn abandoned_runtime_reconciliation_keeps_the_original_side_effect_policy() {
        let now = Utc::now();
        let mut job = sample_job(
            ExecutionJobStatus::Running,
            ExecutionRetrySafety::AtMostOnce,
        );
        job.claimed_by = Some(format!("runtime:{}:old:0", i32::MAX));
        job.lease_expires_at = Some(now - chrono::Duration::seconds(1));
        job.side_effect_started_at = Some(now - chrono::Duration::seconds(10));
        assert!(matches!(
            recovery_plan(
                &job,
                WorkerCoordinationMode::SharedLeases,
                now,
                ReconcileCause::AbandonedRuntimeOwner
            )
            .action,
            RestartAction::MarkLost { .. }
        ));
        job.retry_safety = ExecutionRetrySafety::Idempotent;
        assert!(matches!(
            recovery_plan(
                &job,
                WorkerCoordinationMode::SharedLeases,
                now,
                ReconcileCause::AbandonedRuntimeOwner
            )
            .action,
            RestartAction::Requeue { .. }
        ));
        job.lease_expires_at = Some(now + chrono::Duration::seconds(90));
        assert_eq!(
            recovery_plan(
                &job,
                WorkerCoordinationMode::SharedLeases,
                now,
                ReconcileCause::AbandonedRuntimeOwner
            )
            .action,
            RestartAction::Preserve
        );
    }
    #[test]
    fn shared_worker_startup_preserves_another_workers_live_lease() {
        let now = Utc.with_ymd_and_hms(2026, 7, 17, 8, 0, 0).single().unwrap();
        let mut job = sample_job(
            ExecutionJobStatus::Running,
            ExecutionRetrySafety::Idempotent,
        );
        job.lease_expires_at = Some(now + chrono::Duration::seconds(30));
        assert_eq!(
            startup_recovery_plan(&job, WorkerCoordinationMode::SharedLeases, now).action,
            RestartAction::Preserve
        );
        assert!(matches!(
            startup_recovery_plan(&job, WorkerCoordinationMode::ExclusiveProcess, now).action,
            RestartAction::Requeue { .. }
        ));
    }

    #[test]
    fn shared_worker_startup_recovers_only_after_the_lease_expires() {
        let now = Utc.with_ymd_and_hms(2026, 7, 17, 8, 0, 0).single().unwrap();
        let mut job = sample_job(
            ExecutionJobStatus::Running,
            ExecutionRetrySafety::Idempotent,
        );
        job.lease_expires_at = Some(now - chrono::Duration::milliseconds(1));
        assert!(matches!(
            startup_recovery_plan(&job, WorkerCoordinationMode::SharedLeases, now).action,
            RestartAction::Requeue { .. }
        ));
    }

    #[test]
    fn same_host_absent_process_group_proves_cancelled_background_exit() {
        let mut job = sample_job(
            ExecutionJobStatus::Running,
            ExecutionRetrySafety::ReconcileRequired,
        );
        job.tool_name = "exec/background".to_string();
        job.cancel_requested_at = Some(job.updated_at);
        job.request = json!({ "kind": "background_exec" });
        job.progress_ref = Some(local_background_process_progress_ref(
            i32::MAX,
            "/tmp/background.log",
        ));

        assert_eq!(execution_job_process_group_id(&job), Some(i32::MAX));

        assert!(same_host_cancelled_background_exit_is_proven(
            &job,
            WorkerCoordinationMode::SharedHostLeases,
        ));
        assert!(!same_host_cancelled_background_exit_is_proven(
            &job,
            WorkerCoordinationMode::SharedLeases,
        ));

        let event = restart_cancelled_background_event(&job, "process group absent");
        assert_eq!(event.id, format!("background_output_{}", job.id));
        assert_eq!(event.payload["task_status"], "cancelled");
        assert_eq!(event.payload["wake_policy"], "none");
    }

    #[test]
    fn background_process_identity_accepts_only_typed_post_spawn_checkpoints() {
        let mut job = sample_job(
            ExecutionJobStatus::Running,
            ExecutionRetrySafety::ReconcileRequired,
        );
        job.request = json!({ "kind": "background_exec" });
        job.progress_ref = Some(
            json!({
                "kind": "unrelated_progress",
                "process_group_id": 4242,
            })
            .to_string(),
        );
        assert_eq!(execution_job_process_group_id(&job), None);

        job.progress_ref = Some(local_background_process_progress_ref(
            4242,
            "/tmp/background.log",
        ));
        assert_eq!(execution_job_process_group_id(&job), Some(4242));

        job.request = json!({ "process_group_id": 3131 });
        assert_eq!(
            execution_job_process_group_id(&job),
            Some(3131),
            "legacy timeout-detach requests remain readable"
        );
    }

    #[test]
    fn edge_process_checkpoint_is_typed_but_never_host_killable() {
        let mut job = sample_job(
            ExecutionJobStatus::Running,
            ExecutionRetrySafety::ReconcileRequired,
        );
        job.request = json!({ "kind": "background_exec" });
        job.progress_ref = Some(edge_background_process_progress_ref(
            "edge-node-7",
            4242,
            "/edge/archive/output.log",
        ));

        let checkpoint: serde_json::Value =
            serde_json::from_str(job.progress_ref.as_deref().unwrap()).unwrap();
        assert_eq!(checkpoint["kind"], EDGE_BACKGROUND_PROCESS_PROGRESS_KIND);
        assert_eq!(checkpoint["node_id"], "edge-node-7");
        assert_eq!(checkpoint["process_group_id"], 4242);
        assert_eq!(checkpoint["artifact_path"], "/edge/archive/output.log");
        assert_eq!(
            execution_job_process_group_id(&job),
            None,
            "a container-local Edge PGID must never be sent to host killpg"
        );
    }

    #[test]
    fn expired_edge_owner_requeues_only_before_the_side_effect_boundary() {
        let now = Utc.with_ymd_and_hms(2026, 8, 29, 1, 0, 0).single().unwrap();
        let mut job = sample_job(
            ExecutionJobStatus::Running,
            ExecutionRetrySafety::ReconcileRequired,
        );
        job.lease_expires_at = Some(now - chrono::Duration::seconds(1));

        assert!(matches!(
            recovery_plan(
                &job,
                WorkerCoordinationMode::SharedLeases,
                now,
                ReconcileCause::ExpiredEdgeBackgroundLease,
            )
            .action,
            RestartAction::Requeue { .. }
        ));

        job.side_effect_started_at = Some(now - chrono::Duration::seconds(5));
        assert!(matches!(
            recovery_plan(
                &job,
                WorkerCoordinationMode::SharedLeases,
                now,
                ReconcileCause::ExpiredEdgeBackgroundLease,
            )
            .action,
            RestartAction::MarkLost { reason }
                if reason.contains("owner lease expired")
        ));

        job.lease_expires_at = Some(now + chrono::Duration::seconds(1));
        assert_eq!(
            recovery_plan(
                &job,
                WorkerCoordinationMode::SharedLeases,
                now,
                ReconcileCause::ExpiredEdgeBackgroundLease,
            )
            .action,
            RestartAction::Preserve
        );
    }

    #[test]
    fn typed_outcome_preserves_empty_success_output() {
        let terminal: ExecutionJobTerminal = JobOutcome::Succeeded {
            result_event_id: Some("event_1".to_string()),
            result_refs: Vec::new(),
            exit_code: Some(0),
        }
        .into();
        assert_eq!(terminal.status, ExecutionJobStatus::Succeeded);
        assert_eq!(terminal.result_refs, Vec::<String>::new());
        assert_eq!(terminal.error, None);
    }

    #[test]
    fn mutation_mapping_keeps_conflict_typed() {
        let current = sample_job(
            ExecutionJobStatus::Running,
            ExecutionRetrySafety::AtMostOnce,
        );
        let receipt = JobReceipt::from_mutation(
            JobOperation::Heartbeat,
            ExecutionJobMutation::Conflict {
                current: current.clone(),
            },
        );
        assert_eq!(
            receipt,
            JobReceipt::Conflict {
                operation: JobOperation::Heartbeat,
                current,
            }
        );
    }

    #[test]
    fn lost_group_member_routes_only_through_the_group_barrier() {
        let job = sample_job(
            ExecutionJobStatus::Running,
            ExecutionRetrySafety::AtMostOnce,
        );
        let event = restart_lost_event(&job, "outcome unknown", Some("group-1"), false);
        assert_eq!(event.payload["action_group_id"], "group-1");
        assert_eq!(event.payload["wake_policy"], "none");
        assert_eq!(event.payload["tool_status"], "lost");
    }

    #[test]
    fn standalone_lost_job_retains_one_direct_wake_route() {
        let job = sample_job(
            ExecutionJobStatus::Running,
            ExecutionRetrySafety::AtMostOnce,
        );
        let event = restart_lost_event(&job, "outcome unknown", None, true);
        assert!(!event.payload.contains_key("action_group_id"));
        assert_eq!(event.payload["wake_policy"], "immediate");
    }

    #[test]
    fn explicit_join_marker_overrides_legacy_direct_wake_fallback() {
        let mut job = sample_job(
            ExecutionJobStatus::Running,
            ExecutionRetrySafety::AtMostOnce,
        );
        job.request["_morphz_wake_thread"] = json!(false);
        assert!(!direct_thread_wake_for_job(&job, None).expect("valid join marker"));

        job.request["_morphz_wake_thread"] = json!("false");
        assert!(direct_thread_wake_for_job(&job, None).is_err());
    }
}
