use super::*;
use crate::memory::{DelegationRecord, SessionRecord};
use crate::orchestrator::context::cognitive_version::{
    sealed::{Admission, Spec, Start},
    snapshot::Owner,
};
use sha2::{Digest, Sha256};

fn intent(request: &Event, spec: &Spec) -> Result<String, DynError> {
    Ok(format!(
        "{:x}",
        Sha256::digest(serde_json::to_vec(&("sealed/v1", &request.payload, spec))?)
    ))
}

impl Orchestrator {
    pub(crate) async fn admit_fork(&self, request: Event, spec: Spec) -> Result<String, DynError> {
        let v = self
            .context_engine
            .versions
            .as_ref()
            .ok_or("cognitive versions disabled")?;
        let id = required_payload_str(&request, "delegation_id")?;
        let store = self
            .context_engine
            .session_store()
            .ok_or("no session store")?;
        let owner = Owner {
            session: required_payload_str(&request, "parent_session_id")?.into(),
            context: required_payload_str(&request, "parent_context_id")?.into(),
            principal: required_payload_str(&request, "principal_id")?.into(),
        };
        let expected = intent(&request, &spec)?;
        Box::pin(self.start_checked(&request, &mut None, Some(&spec))).await?;
        let admitted = v
            .startup(&owner, id)
            .await?
            .ok_or("missing fork admission")?;
        if expected != admitted.intent {
            return Err("fork command conflict".into());
        }
        let record = store.get_delegation(id).await?.ok_or("missing fork")?;
        let receipt = json!({"delegation_id":id,"mode":request.payload["mode"],"status":record.status.as_str(),
            "resolved_model":admitted.model,"child_session_id":record.child_session_id,"child_context_id":record.child_context_id,
            "snapshot_id":spec.initial_context.snapshot_id,"execution":"sealed","result_event_id":record.result_event_id});
        if record.status == DelegationStatus::Running {
            self.launch_fork(record)?;
        }
        Ok(receipt.to_string())
    }

    pub(super) async fn preflight_fork(
        &self,
        request: &Event,
        parent: &SessionRecord,
        selection: crate::model_selection::ModelSelection,
        spec: &Spec,
    ) -> Result<Admission, DynError> {
        let v = self
            .context_engine
            .versions
            .as_ref()
            .ok_or("cognitive versions disabled")?;
        spec.validate()?;
        let task = required_payload_str(request, "task")?;
        if task.trim().is_empty() || task.len() > 128 * 1024 {
            return Err("invalid fork task".into());
        }
        let start = Start {
            owner: Owner::for_session(parent, required_payload_str(request, "principal_id")?),
            spec: spec.clone(),
            command: required_payload_str(request, "delegation_id")?.into(),
            task: task.trim().to_owned(),
            success_when: request
                .payload
                .get("success_when")
                .and_then(|v| v.as_str())
                .map(str::to_owned),
            model: selection.model.or_else(|| self.client.model()),
            effort: selection.reasoning_effort.or_else(|| {
                self.client
                    .reasoning_effort()
                    .map(|m| m.as_str().to_string())
            }),
            deadline: Utc::now().timestamp_millis() + i64::from(spec.execution.timeout_secs) * 1000,
            intent: intent(request, spec)?,
        };
        tokio::time::timeout(
            Duration::from_secs(spec.execution.timeout_secs.into()),
            v.preflight(start, &self.context_engine, self.client.as_ref()),
        )
        .await?
    }

    pub(super) fn launch_fork(&self, record: DelegationRecord) -> Result<(), DynError> {
        let this = self
            .self_ref
            .get()
            .and_then(|w| w.upgrade())
            .ok_or("missing runtime")?;
        tokio::spawn(async move {
            if let Err(e) = this.drive_fork(record).await {
                tracing::warn!(error=%e,event_code="runtime.fork.unsettled","Sealed delegation needs recovery");
            }
        });
        Ok(())
    }
    async fn drive_fork(&self, d: DelegationRecord) -> Result<(), DynError> {
        let v = self.context_engine.versions.as_ref().ok_or("disabled")?;
        let Some(_guard) = v.claim_runner(&d.id).await? else {
            return Ok(());
        };
        let o = Owner {
            session: d.parent_session_id.clone(),
            context: d.parent_context_id.clone(),
            principal: d
                .initiating_principal_id
                .clone()
                .ok_or("missing principal")?,
        };
        let store = self.context_engine.session_store().ok_or("no store")?;
        let live = store
            .get_delegation(&d.id)
            .await?
            .ok_or("missing delegation")?;
        if live.status != DelegationStatus::Running {
            return Ok(());
        }
        let mut cancelled = v.cancels.subscribe();
        let run = async {
            let s = v.startup(&o, &d.id).await?.ok_or("unavailable fork")?;
            if s.owner != o || s.command != d.id {
                return Err::<serde_json::Value, DynError>("fork owner mismatch".into());
            }
            let ms = s.deadline - Utc::now().timestamp_millis();
            if ms <= 0 {
                return Err("fork deadline elapsed".into());
            }
            let pending =
                v.execute_sealed(&s, &self.context_engine, self.client.as_ref(), |resource| {
                    let context = &o.context;
                    Box::pin(async move {
                        self.admit_provider_circuit(&resource, context, false)
                            .await?;
                        let deadline = tokio::time::Instant::now()
                            + Duration::from_secs(
                                self.orchestrator_config
                                    .model_provider_queue_timeout_secs
                                    .max(1),
                            );
                        let permit = self.acquire_model_provider_slot(deadline).await?;
                        Ok(Box::new(permit) as Box<dyn Send>)
                    })
                });
            tokio::time::timeout(Duration::from_millis(ms as u64), Box::pin(pending)).await?
        };

        tokio::pin!(run);
        let result = loop {
            tokio::select! {
                biased;
                signal=cancelled.recv()=>match signal{
                    Ok(id) if id==d.id=>return Ok(()),
                    Ok(_)=>{},
                    Err(_)=>if !store.get_delegation(&d.id).await?.is_some_and(|r|r.status==DelegationStatus::Running){return Ok(())}
                },
                outcome=&mut run=>break outcome,
            }
        };
        let (status, text) = match result {
            Ok(v) => ("success", v.to_string()),
            Err(e) => {
                let reason = match e.to_string().as_str() {
                    "FORK_OUTCOME_UNKNOWN" => "outcome_unknown",
                    "fork round limit reached" => "round_limit",
                    "fork deadline elapsed" | "deadline has elapsed" => "timeout",
                    "INPUT_TOO_LARGE" => "input_too_large",
                    _ => "sealed_execution_failed",
                };
                (
                    "error",
                    json!({"delegation_id":d.id,"status":"failed","reason":reason}).to_string(),
                )
            }
        };
        let event = Event::new(
            format!("fork_return_{}", d.id),
            format!("Sub-Agent-{}", d.child_session_id),
            TYPE_TOOL_OUTPUT.into(),
            "chat/tool_output".into(),
            [
                ("context_id".into(), json!(o.context)),
                ("session_id".into(), json!(o.session)),
                ("delegation_id".into(), json!(d.id)),
                ("subagent_context_id".into(), json!(d.child_context_id)),
                ("subagent_session_id".into(), json!(d.child_session_id)),
                ("output_empty".into(), json!(false)),
                ("tool_name".into(), json!("delegate")),
                ("tool_status".into(), json!(status)),
                ("text".into(), json!(text)),
            ]
            .into_iter()
            .collect(),
        );
        let mut notice = event.clone();
        if let Err(e) = self.commit_delegation_return(&d, event).await {
            if !e.is::<crate::orchestrator::context::cognitive_version::sealed::DeliveryRevoked>() {
                return Err(e);
            }
            notice.payload.insert("tool_status".into(), json!("error"));
            notice.payload.insert("text".into(),json!(json!({"delegation_id":d.id,"status":"failed","reason":"authorization_revoked"}).to_string()));
            self.commit_delegation_return(&d, notice).await?;
        }
        Ok(())
    }
}
