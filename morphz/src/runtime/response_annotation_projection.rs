//! Authorized, bounded, read-only display projection. Immutable Events are
//! the source; this module never writes activity state or asks a model.
use super::{MorphzRuntime, RuntimeError, SchedulerThreadSnapshot};
use crate::event::{Event, TYPE_TOOL_OUTPUT};
use crate::memory::{QueryFilter, ThreadLifecycle, ThreadSignalStatus};
use crate::orchestrator::context::ContextViewManifest;
use crate::response_annotations::{
    annotations_from_authorized_event, project_execution, AnnotationKind, AnnotationRecord,
    ExecutionFact, ExecutionScope, Protocol,
};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};

const SOURCE_LIMIT: usize = 128;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct ThreadStepAnnotation {
    pub job_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub intent: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct ThreadResponseAnnotations {
    pub protocol: Protocol,
    pub scope: ExecutionScope,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub progress: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<String>,
    pub steps: Vec<ThreadStepAnnotation>,
    pub source_count: usize,
    /// Tail sources are bounded. Incomplete history never pretends to know
    /// the first valid whole-task title; clients retain their original intent.
    pub truncated: bool,
    /// Request proof bounds can omit a step without invalidating the independently
    /// verified whole-task title or claiming the omitted step was inspected.
    #[serde(default)]
    pub steps_truncated: bool,
}

struct AnnotationJob<'a> {
    id: String,
    thread_id: String,
    agent_id: String,
    context_id: String,
    session_id: String,
    activation_id: String,
    tool_call_id: Option<String>,
    tool_name: String,
    target_id: String,
    status: crate::memory::ExecutionJobStatus,
    result_event_id: Option<String>,
    request: Option<&'a serde_json::Value>,
}
macro_rules! annotation_job {
    ($job:expr, $request:expr, $call_id:expr) => {{
        let job = $job;
        AnnotationJob {
            id: job.id.clone(),
            thread_id: job.thread_id.clone(),
            agent_id: job.agent_id.clone(),
            context_id: job.context_id.clone(),
            session_id: job.session_id.clone(),
            activation_id: job.activation_id.clone(),
            tool_call_id: $call_id,
            tool_name: job.tool_name.clone(),
            target_id: job.target_id.clone(),
            status: job.status,
            result_event_id: job.result_event_id.clone(),
            request: $request,
        }
    }};
}

fn text<'a>(event: &'a Event, key: &str) -> Option<&'a str> {
    event.payload.get(key).and_then(serde_json::Value::as_str)
}
fn routed(event: &Event, snapshot: &SchedulerThreadSnapshot) -> bool {
    let thread = &snapshot.thread;
    text(event, "context_id") == Some(thread.context_id.as_str())
        && text(event, "session_id") == Some(thread.session_id.as_str())
        && text(event, "thread_id") == Some(thread.id.as_str())
        && text(event, "root_turn_id") == Some(thread.root_turn_id.as_str())
        && event
            .payload
            .get("thread_generation")
            .and_then(serde_json::Value::as_u64)
            == Some(thread.generation)
        && text(event, "principal_id") == thread.initiating_principal_id.as_deref()
}

/// An immutable physical Job can outlive a rejected replay with the same
/// call ID. Match the complete business arguments, not just that ID. Only
/// the top-level annotation carrier and known Runtime route fields differ.
fn intent_arguments_match(
    source_arguments: &str,
    job_request: &serde_json::Value,
    job_target_id: &str,
) -> bool {
    let Ok(mut source) = serde_json::from_str::<serde_json::Value>(source_arguments) else {
        return false;
    };
    let Some(object) = source.as_object_mut() else {
        return false;
    };
    object.remove("_annotations");
    let Ok(encoded) = serde_json::to_string(&source) else {
        return false;
    };
    let Ok(invocation) = crate::execution_target::split_target_argument(&encoded) else {
        return false;
    };
    if invocation.explicit_target && invocation.target_id != job_target_id {
        return false;
    }
    let Ok(business) = serde_json::from_str::<serde_json::Value>(&invocation.tool_arguments) else {
        return false;
    };
    let mut actual = job_request.clone();
    let Some(object) = actual.as_object_mut() else {
        return false;
    };
    for key in [
        crate::execution_target::EXECUTION_ROUTE_REQUEST_KEY,
        crate::execution_target::ARTIFACT_TRANSFER_ROUTES_REQUEST_KEY,
        crate::approval::CAPABILITY_LEASE_OBJECTIVE_REQUEST_KEY,
        "_morphz_action_group_id",
        "_morphz_wake_thread",
    ] {
        object.remove(key);
    }
    business == actual
}

fn propagate_intent_to_background_children(
    steps: &mut BTreeMap<String, ThreadStepAnnotation>,
    job_witnesses: &[AnnotationJob<'_>],
    parent_job: &AnnotationJob<'_>,
    intent: &str,
) {
    let Some(parent_call_id) = parent_job.tool_call_id.as_deref() else {
        return;
    };
    let background_call_id = format!("{parent_call_id}:background");
    for candidate in job_witnesses.iter().filter(|candidate| {
        candidate.id != parent_job.id
            && candidate.tool_name == "exec/background"
            && candidate.thread_id == parent_job.thread_id
            && candidate.agent_id == parent_job.agent_id
            && candidate.context_id == parent_job.context_id
            && candidate.session_id == parent_job.session_id
            && candidate.activation_id == parent_job.activation_id
            && candidate.target_id == parent_job.target_id
            && candidate.tool_call_id.as_deref() == Some(background_call_id.as_str())
    }) {
        steps
            .entry(candidate.id.clone())
            .or_insert_with(|| ThreadStepAnnotation {
                job_id: candidate.id.clone(),
                intent: None,
                result: None,
            })
            .intent
            .get_or_insert_with(|| intent.to_owned());
    }
}

impl MorphzRuntime {
    pub(super) async fn attach_response_annotations(
        &self,
        context_id: &str,
        snapshots: &mut [SchedulerThreadSnapshot],
    ) -> Result<(), RuntimeError> {
        self.attach_response_annotations_with_headers(context_id, snapshots, &[])
            .await
    }

    pub(super) async fn attach_response_annotations_with_headers(
        &self,
        context_id: &str,
        snapshots: &mut [SchedulerThreadSnapshot],
        headers: &[crate::memory::job_header::JobHeader],
    ) -> Result<(), RuntimeError> {
        // Only an actual visible candidate intent can request an argument proof.
        // Cache each exact point once; headers and public responses never acquire
        // physical arguments. A page has a 1 MiB total / 256 KiB per-Job bound.
        let mut proof_budget = 1024 * 1024usize;
        let mut proof_cache =
            HashMap::<String, crate::memory::job_header::ProjectionRequest>::new();
        let ids = snapshots
            .iter()
            .filter(|snapshot| {
                !snapshot.thread.response_annotations.is_off()
                    && snapshot.thread.context_id == context_id
            })
            .map(|snapshot| snapshot.thread.id.clone())
            .collect::<Vec<_>>();
        if ids.is_empty() {
            return Ok(());
        }
        let Some(context) = self.inner.store.get_context(context_id).await? else {
            return Ok(());
        };
        let sources = self
            .inner
            .store
            .list_thread_event_sources(
                context_id,
                &ids,
                crate::event::TYPE_AGENT_CALL,
                &["chat/assistant_call", "runtime/thread_waiting"],
                SOURCE_LIMIT + 1,
            )
            .await?;
        let activation_ids = sources
            .iter()
            .filter_map(|event| text(event, "activation_id").map(str::to_string))
            .collect::<HashSet<_>>()
            .into_iter()
            .collect::<Vec<_>>();
        let activations = self
            .inner
            .store
            .list_thread_activations_by_ids(context_id, &activation_ids)
            .await?
            .into_iter()
            .map(|activation| (activation.id.clone(), activation))
            .collect::<HashMap<_, _>>();
        let mut revision_event_ids = HashSet::new();
        let mut evidence_ids = HashSet::new();
        for source in &sources {
            let Some(thread_id) = text(source, "thread_id") else {
                continue;
            };
            let Some(snapshot) = snapshots.iter().find(|s| s.thread.id == thread_id) else {
                continue;
            };
            let scope = ExecutionScope {
                execution_id: thread_id.into(),
                generation: snapshot.thread.generation,
            };
            if let Ok(Some(bundle)) = annotations_from_authorized_event(source, &scope) {
                if bundle.protocol != snapshot.thread.response_annotations {
                    continue;
                }
                if let Some(revision) = &bundle.title_input_revision {
                    evidence_ids.insert(revision.event_id.clone());
                    revision_event_ids.insert(revision.event_id.clone());
                }
                evidence_ids.extend(
                    bundle
                        .records
                        .iter()
                        .filter_map(|record| record.observation_event_id.clone()),
                );
            }
        }
        let mut signals = Vec::new();
        for chunk in revision_event_ids
            .into_iter()
            .collect::<Vec<_>>()
            .chunks(256)
        {
            signals.extend(
                self.inner
                    .store
                    .list_annotation_revision_signals(context_id, &ids, chunk)
                    .await?,
            );
        }
        let mut evidence = HashMap::new();
        // Bound SQL bind counts even when the Scheduler selects many Threads.
        for chunk in evidence_ids.into_iter().collect::<Vec<_>>().chunks(256) {
            for event in self
                .inner
                .store
                .query(QueryFilter {
                    context_id: Some(context_id.into()),
                    event_ids: chunk.to_vec(),
                    ..Default::default()
                })
                .await?
            {
                evidence.insert(event.id.clone(), event);
            }
        }
        let mut by_thread = HashMap::<String, Vec<Event>>::new();
        for source in sources {
            if let Some(id) = text(&source, "thread_id") {
                by_thread.entry(id.into()).or_default().push(source);
            }
        }
        let mut sessions = HashMap::new();
        for snapshot in snapshots.iter_mut() {
            if !ids.contains(&snapshot.thread.id) {
                continue;
            }
            let thread = &snapshot.thread;
            if !sessions.contains_key(&thread.session_id) {
                sessions.insert(
                    thread.session_id.clone(),
                    self.inner.store.get_session(&thread.session_id).await?,
                );
            }
            let Some(session) = sessions.get(&thread.session_id).and_then(Option::as_ref) else {
                continue;
            };
            if session.context_id != thread.context_id
                || session.agent_id != thread.agent_id
                || context.agent_id != thread.agent_id
            {
                continue;
            }
            let scope = ExecutionScope {
                execution_id: thread.id.clone(),
                generation: thread.generation,
            };
            let mut thread_sources = by_thread.remove(&thread.id).unwrap_or_default();
            let truncated = thread_sources.len() > SOURCE_LIMIT;
            if truncated {
                thread_sources.remove(0);
            }
            let source_count = thread_sources.len();
            let terminal_sequence = snapshot
                .outcome
                .as_ref()
                .filter(|outcome| {
                    outcome.thread_id == thread.id
                        && outcome.thread_generation == thread.generation
                        && outcome.session_id == thread.session_id
                        && outcome.root_turn_id == thread.root_turn_id
                        && outcome.terminal_kind == thread.lifecycle
                })
                .and_then(|outcome| outcome.terminal_event_sequence);
            let terminal_sequence = if terminal_sequence.is_none() && thread.lifecycle.is_terminal()
            {
                self.inner.store.thread_terminal_sequence(thread).await?
            } else {
                terminal_sequence
            };
            let mut records = Vec::<AnnotationRecord>::new();
            let mut steps = BTreeMap::<String, ThreadStepAnnotation>::new();
            let mut steps_truncated = headers
                .iter()
                .any(|job| job.thread_id == thread.id && job.tool_call_id.is_none());
            let job_witnesses = snapshot
                .activations
                .iter()
                .flat_map(|activation| activation.jobs.iter())
                .map(|snapshot| {
                    annotation_job!(
                        &snapshot.job,
                        Some(&snapshot.job.request),
                        Some(snapshot.job.tool_call_id.clone())
                    )
                })
                .chain(
                    headers
                        .iter()
                        .filter(|job| job.thread_id == thread.id)
                        .map(|job| annotation_job!(job, None, job.tool_call_id.clone())),
                )
                .collect::<Vec<_>>();
            for source in thread_sources {
                if terminal_sequence.is_some_and(|sequence| {
                    source
                        .sequence
                        .is_none_or(|source_sequence| source_sequence > sequence)
                }) {
                    continue;
                }
                if !routed(&source, snapshot) {
                    continue;
                }
                let Some(activation_id) = text(&source, "activation_id") else {
                    continue;
                };
                let Some(activation) = activations.get(activation_id) else {
                    continue;
                };
                if activation.agent_id != thread.agent_id
                    || activation.context_id != thread.context_id
                    || activation.session_id != thread.session_id
                    || activation.root_turn_id != thread.root_turn_id
                    || activation.generation != thread.generation
                    || activation.initiating_principal_id != thread.initiating_principal_id
                {
                    continue;
                }
                let Ok(Some(mut bundle)) = annotations_from_authorized_event(&source, &scope)
                else {
                    continue;
                };
                if bundle.protocol != thread.response_annotations {
                    continue;
                }
                let Some(manifest) =
                    source
                        .payload
                        .get("context_view_manifest")
                        .and_then(|value| {
                            serde_json::from_value::<ContextViewManifest>(value.clone()).ok()
                        })
                else {
                    continue;
                };
                if manifest.context_id != thread.context_id
                    || source
                        .sequence
                        .is_none_or(|sequence| manifest.event_sequence_upper_bound >= sequence)
                {
                    continue;
                }
                if let Some(revision) = &bundle.title_input_revision {
                    let valid = evidence.get(&revision.event_id).is_some_and(|event| {
                        event.topic == "chat/steering"
                            && routed(event, snapshot)
                            && event.sequence == Some(revision.sequence)
                            && revision.sequence <= manifest.event_sequence_upper_bound
                            && signals.iter().any(|signal| {
                                signal.thread_id == thread.id
                                    && signal.thread_generation == thread.generation
                                    && signal.event_id == event.id
                                    && signal.sequence == revision.sequence
                                    && signal.principal_id == thread.initiating_principal_id
                                    && signal.kind == "chat/steering"
                                    && signal.status != ThreadSignalStatus::Pending
                            })
                    });
                    if !valid {
                        bundle
                            .records
                            .retain(|record| record.kind != AnnotationKind::Title);
                    }
                } else if source
                    .payload
                    .get(crate::response_annotations::BUNDLE_PAYLOAD_KEY)
                    .and_then(|value| value.get("title_input_revision"))
                    .is_some_and(|value| !value.is_null())
                {
                    bundle
                        .records
                        .retain(|record| record.kind != AnnotationKind::Title);
                }
                for record in bundle.records {
                    let mut jobs = job_witnesses.iter();
                    match record.kind {
                        AnnotationKind::Intent => {
                            // A model attempt ID is not a physical Activation ID.
                            // Follow the actual source Event's route, never call_id alone.
                            let mut matched = None;
                            for job in jobs.filter(|job| {
                                job.thread_id == thread.id
                                    && job.agent_id == thread.agent_id
                                    && job.context_id == thread.context_id
                                    && job.session_id == thread.session_id
                                    && job.activation_id == activation_id
                                    && job.tool_call_id.as_deref() == record.call_id.as_deref()
                            }) {
                                let arguments = source
                                    .payload
                                    .get("tool_calls")
                                    .and_then(serde_json::Value::as_array)
                                    .and_then(|calls| {
                                        calls.iter().find(|call| {
                                            call.get("id").and_then(serde_json::Value::as_str)
                                                == job.tool_call_id.as_deref()
                                                && call
                                                    .pointer("/function/name")
                                                    .and_then(serde_json::Value::as_str)
                                                    == Some(job.tool_name.as_str())
                                        })
                                    })
                                    .and_then(|call| call.pointer("/function/arguments"))
                                    .and_then(serde_json::Value::as_str);
                                let Some(arguments) = arguments else {
                                    continue;
                                };
                                let request = if let Some(request) = job.request {
                                    Some(request)
                                } else {
                                    if !proof_cache.contains_key(&job.id) {
                                        let budget = proof_budget.min(256 * 1024);
                                        if budget == 0 {
                                            steps_truncated = true;
                                            continue;
                                        }
                                        let proof = self
                                            .inner
                                            .store
                                            .read_job_projection_request(
                                                &job.context_id,
                                                &job.session_id,
                                                &job.thread_id,
                                                &job.id,
                                                budget,
                                            )
                                            .await?;
                                        proof_budget =
                                            proof_budget.saturating_sub(proof.bytes_read);
                                        proof_cache.insert(job.id.clone(), proof);
                                    }
                                    let proof = &proof_cache[&job.id];
                                    steps_truncated |= proof.truncated || proof.request.is_none();
                                    proof.request.as_ref()
                                };
                                if request.is_some_and(|request| {
                                    intent_arguments_match(arguments, request, &job.target_id)
                                }) {
                                    matched = Some(job);
                                    break;
                                }
                            }
                            if let Some(job) = matched {
                                steps
                                    .entry(job.id.clone())
                                    .or_insert_with(|| ThreadStepAnnotation {
                                        job_id: job.id.clone(),
                                        intent: None,
                                        result: None,
                                    })
                                    .intent = Some(record.value.clone());
                                propagate_intent_to_background_children(
                                    &mut steps,
                                    &job_witnesses,
                                    job,
                                    &record.value,
                                );
                            }
                        }
                        AnnotationKind::ObservationResult => {
                            let receipt = record
                                .observation_event_id
                                .as_ref()
                                .and_then(|id| evidence.get(id));
                            if let Some(receipt) = receipt.filter(|event| {
                                event.event_type == TYPE_TOOL_OUTPUT
                                    && routed(event, snapshot)
                                    && event.sequence.is_some_and(|sequence| {
                                        sequence <= manifest.event_sequence_upper_bound
                                            && Some(sequence) < source.sequence
                                    })
                            }) {
                                if let Some(job) = jobs.find(|job| {
                                    job.thread_id == thread.id
                                        && job.agent_id == thread.agent_id
                                        && job.context_id == thread.context_id
                                        && job.session_id == thread.session_id
                                        && job.status.is_terminal()
                                        && job.result_event_id.as_deref()
                                            == Some(receipt.id.as_str())
                                        && text(receipt, "activation_id")
                                            == Some(job.activation_id.as_str())
                                        && text(receipt, "tool_call_id")
                                            == job.tool_call_id.as_deref()
                                }) {
                                    steps
                                        .entry(job.id.clone())
                                        .or_insert_with(|| ThreadStepAnnotation {
                                            job_id: job.id.clone(),
                                            intent: None,
                                            result: None,
                                        })
                                        .result = Some(record.value.clone());
                                }
                            }
                        }
                        AnnotationKind::Result
                            if source.payload.get("terminal_outcome")
                                != Some(&serde_json::json!(true)) =>
                        {
                            continue
                        }
                        _ => (),
                    }
                    records.push(record);
                }
            }
            let fact = ExecutionFact {
                scope: scope.clone(),
                status: thread.lifecycle.as_str().into(),
                terminal: thread.lifecycle.is_terminal(),
                terminal_sequence,
            };
            let projection = project_execution(&fact, &records);
            snapshot.response_annotations = Some(ThreadResponseAnnotations {
                protocol: thread.response_annotations,
                scope,
                title: (!truncated).then_some(projection.title).flatten(),
                progress: projection.progress,
                result: if terminal_sequence.is_some()
                    && thread.lifecycle != ThreadLifecycle::Cancelled
                {
                    projection.result
                } else {
                    None
                },
                steps: steps.into_values().collect(),
                source_count,
                truncated,
                steps_truncated,
            });
        }
        // A cancellation/supersede racing the read cannot expose metadata
        // owned by the generation that has just lost its authority.
        let current = self
            .inner
            .store
            .list_threads_by_ids(context_id, &ids)
            .await?
            .into_iter()
            .map(|thread| (thread.id.clone(), thread))
            .collect::<HashMap<_, _>>();
        for snapshot in snapshots {
            if snapshot.response_annotations.is_some()
                && current.get(&snapshot.thread.id).is_none_or(|thread| {
                    thread.generation != snapshot.thread.generation
                        || thread.response_annotations != snapshot.thread.response_annotations
                        || thread.lifecycle != snapshot.thread.lifecycle
                })
            {
                snapshot.response_annotations = None;
            }
        }
        Ok(())
    }

    /// The caller authorizes the Session first. `Some(None)` is an existing
    /// Off/legacy Thread, whereas `None` is a missing or cross-Session route.
    pub async fn session_thread_annotations(
        &self,
        context_id: &str,
        session_id: &str,
        thread_id: &str,
    ) -> Result<Option<Option<ThreadResponseAnnotations>>, RuntimeError> {
        let Some(thread) = self.session_thread_by_id(session_id, thread_id).await? else {
            return Ok(None);
        };
        if thread.context_id != context_id {
            return Ok(None);
        }
        if thread.response_annotations.is_off() {
            return Ok(Some(None));
        }
        let Some(mut detail) = self.thread_detail_metadata(context_id, thread_id).await? else {
            return Ok(None);
        };
        self.attach_response_annotations(context_id, std::slice::from_mut(&mut detail.snapshot))
            .await?;
        Ok(Some(detail.snapshot.response_annotations))
    }
}

#[cfg(test)]
mod tests {
    use super::{
        intent_arguments_match, propagate_intent_to_background_children, AnnotationJob,
        ThreadStepAnnotation,
    };
    use crate::memory::ExecutionJobStatus;
    use serde_json::json;
    use std::collections::BTreeMap;

    #[test]
    fn intent_matches_exact_business_arguments_with_runtime_routes() {
        let request = json!({
            "command": "read-only",
            "options": {"_annotations": "business data", "target": "nested"},
            "_morphz_execution_route": {"target_id": "synthetic-target"},
            "_morphz_artifact_transfer_routes": {},
            "_morphz_capability_lease_objective_id": "synthetic-objective",
            "_morphz_action_group_id": "synthetic-group",
            "_morphz_wake_thread": false
        });
        let mut source = json!({
            "command": "read-only",
            "options": {"_annotations": "business data", "target": "nested"},
            "target": "synthetic-target",
            "_annotations": {"intent": "read"}
        });
        assert!(intent_arguments_match(
            &source.to_string(),
            &request,
            "synthetic-target"
        ));
        source["command"] = json!("different-business-operation");
        assert!(!intent_arguments_match(
            &source.to_string(),
            &request,
            "synthetic-target"
        ));
        source["command"] = json!("read-only");
        source["options"]["_annotations"] = json!("changed nested business data");
        assert!(!intent_arguments_match(
            &source.to_string(),
            &request,
            "synthetic-target"
        ));
        source["options"]["_annotations"] = json!("business data");
        source["target"] = json!("other-target");
        assert!(!intent_arguments_match(
            &source.to_string(),
            &request,
            "synthetic-target"
        ));
        source.as_object_mut().unwrap().remove("target");
        assert!(intent_arguments_match(
            &source.to_string(),
            &request,
            "synthetic-target"
        ));
    }

    #[test]
    fn verified_parent_intent_propagates_only_to_matching_background_child() {
        let make_job = |id: &str, tool: &str, act: &str, target: &str, call_id: &str| {
            AnnotationJob {
                id: id.into(),
                thread_id: "thread-1".into(),
                agent_id: "agent-1".into(),
                context_id: "ctx-1".into(),
                session_id: "sess-1".into(),
                activation_id: act.into(),
                tool_call_id: Some(call_id.into()),
                tool_name: tool.into(),
                target_id: target.into(),
                status: ExecutionJobStatus::Running,
                result_event_id: None,
                request: None,
            }
        };
        let parent = make_job("job-parent", "exec", "act-1", "edge-a", "call-1");
        let matching_bg = make_job(
            "job-bg-match",
            "exec/background",
            "act-1",
            "edge-a",
            "call-1:background",
        );
        let wrong_activation = make_job(
            "job-bg-wrong-act",
            "exec/background",
            "act-2",
            "edge-a",
            "call-1:background",
        );
        let wrong_call = make_job(
            "job-bg-wrong-call",
            "exec/background",
            "act-1",
            "edge-a",
            "call-2:background",
        );
        let wrong_target = make_job(
            "job-bg-wrong-target",
            "exec/background",
            "act-1",
            "edge-b",
            "call-1:background",
        );
        let witnesses = vec![
            matching_bg,
            wrong_activation,
            wrong_call,
            wrong_target,
        ];
        let mut steps = BTreeMap::<String, ThreadStepAnnotation>::new();
        propagate_intent_to_background_children(
            &mut steps,
            &witnesses,
            &parent,
            "用 mo 查看当前磁盘占用",
        );
        assert_eq!(
            steps
                .get("job-bg-match")
                .and_then(|s| s.intent.as_deref()),
            Some("用 mo 查看当前磁盘占用")
        );
        assert!(!steps.contains_key("job-bg-wrong-act"));
        assert!(!steps.contains_key("job-bg-wrong-call"));
        assert!(!steps.contains_key("job-bg-wrong-target"));
    }
}
