use super::*;
use crate::memory::{DelegationRecord, SessionRecord};
use crate::orchestrator::context::cognitive_version::{
    sealed::{Admission, Meter, Spec, Start},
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
        let mut created = None;
        Box::pin(self.start_checked(&request, &mut created, Some(&spec))).await?;
        let admitted = v
            .startup(&owner, id)
            .await?
            .ok_or("missing fork admission")?;
        if expected != admitted.intent {
            return Err("fork command conflict".into());
        }
        let record = store.get_delegation(id).await?.ok_or("missing fork")?;
        let mut receipt = json!({"delegation_id":id,"mode":request.payload["mode"],"status":record.status.as_str(),
            "resolved_model":admitted.model,"child_session_id":record.child_session_id,"child_context_id":record.child_context_id,
            "snapshot_id":spec.initial_context.snapshot_id,"execution":spec.execution.profile,"result_event_id":record.result_event_id});
        if admitted.private_result() {
            receipt["result"] = json!("context_snapshot.result");
        }
        if record.status == DelegationStatus::Running {
            if spec.execution.profile == "sealed" {
                self.launch_fork(record)?;
            } else if created.is_some() {
                self.register_session_context(&record.child_session_id, &record.child_context_id);
                if let Some(services) = &self.durable_approvals {
                    let child = store
                        .get_session(&record.child_session_id)
                        .await?
                        .ok_or("no child")?;
                    services
                        .broker
                        .set_session_agent(&child.id, &child.agent_id);
                    services
                        .broker
                        .set_session_permission_mode(&child.id, child.permission_mode);
                    services
                        .broker
                        .set_session_sandbox_mode(&child.id, child.sandbox_mode);
                }
                let root = format!(
                    "fork_work_{}",
                    id.strip_prefix("delegation_").ok_or("bad route")?
                );
                if let Some(input) = self
                    .context_engine
                    .find_event(&record.child_context_id, &root)
                    .await?
                {
                    if let Err(e) = self.bus.dispatch_persisted(input).await {
                        tracing::warn!(
                            event_code = "orchestrator.cognitive_delegation.signal_recovery_pending",
                            error = %e,
                            "Committed fork signal awaiting scheduler recovery"
                        );
                    }
                }
            }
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
        let mut routing = serde_json::Map::new();
        routing.insert("mode".into(), request.payload["mode"].clone());
        if let Some(root) = request.payload.get("root_turn_id") {
            routing.insert("cost_parent_root".into(), root.clone());
        }
        if let Some(id) = request.payload.get("thread_id").and_then(|v| v.as_str()) {
            if let Some(thread) = self
                .context_engine
                .session_store()
                .ok_or("no store")?
                .get_thread(id)
                .await?
            {
                if thread.session_id != parent.id || thread.context_id != parent.context_id {
                    return Err("wrong parent".into());
                }
                routing.insert("cost_parent_root".into(), json!(thread.root_turn_id));
                if !thread.response_annotations.is_off() {
                    routing.insert(
                        "response_annotations".into(),
                        json!(thread.response_annotations),
                    );
                }
            }
        }
        if !spec.execution.files.is_empty() {
            for key in ["thread_id", "activation_id"] {
                routing.insert(key.into(), json!(required_payload_str(request, key)?));
            }
        }
        let mut start = Start {
            routing,
            agent: parent.agent_id.clone(),
            owner: Owner::for_session(parent, required_payload_str(request, "principal_id")?),
            spec: spec.clone(),
            command: required_payload_str(request, "delegation_id")?.into(),
            task: if task.trim()
                == crate::orchestrator::context::cognitive_version::historical::ORIGINAL
            {
                task.trim().to_owned()
            } else {
                task.to_owned()
            },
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
            // Without an explicit timeout a run is valid for the lifetime
            // of its private journal; no independent five-minute watchdog.
            deadline: Utc::now().timestamp_millis()
                + spec.execution.timeout_secs.map_or(
                    crate::orchestrator::context::cognitive_version::PRIVATE_LIFE,
                    |secs| i64::from(secs) * 1000,
                ),
            intent: intent(request, spec)?,
        };
        if let Some(first) = start.spec.execution.files.first() {
            let (route, _) = self.fork_workspace(&start, &first.path).await?;
            start.routing.insert("read_route".into(), json!(route));
        }
        let native = if spec.execution.profile == "normal" {
            Some(format_posture_system_prompt(
                configured_system_prompt()?.0,
                SessionPosture::Work,
                None,
            )?)
        } else {
            None
        };
        tokio::time::timeout(
            Duration::from_millis(
                start
                    .deadline
                    .saturating_sub(Utc::now().timestamp_millis())
                    .max(0) as u64,
            ),
            v.preflight(
                start,
                &self.context_engine,
                self.client.as_ref(),
                native
                    .as_deref()
                    .map(|s| (s, self.tool_definitions.as_slice())),
            ),
        )
        .await?
    }

    // Bind the caller's actual execution node, never a directory supplied
    // by the model. A changed target must not resolve against this machine.
    async fn fork_workspace(
        &self,
        s: &Start,
        path: &str,
    ) -> Result<
        (
            crate::execution_target::ExecutionRouteSnapshot,
            crate::permission::PermissionProfile,
        ),
        DynError,
    > {
        use crate::execution_target::ExecutionRouteSnapshot;
        let o = &s.owner;
        let key = |name: &str| {
            s.routing
                .get(name)
                .and_then(|v| v.as_str())
                .ok_or("FORK_READ_NO_CALLER")
        };
        let store = self.context_engine.session_store().ok_or("no store")?;
        let thread = store
            .get_thread(key("thread_id")?)
            .await?
            .ok_or("FORK_READ_NO_CALLER")?;
        if thread.session_id != o.session
            || thread.context_id != o.context
            || thread.agent_id != s.agent
            || self.registry.get("read").is_none()
        {
            return Err("FORK_READ_FORBIDDEN".into());
        }
        let dispatcher = self
            .execution_targets
            .as_ref()
            .ok_or("FORK_READ_NO_TARGET")?;
        let id = match thread.target_id.as_ref() {
            Some(id) => id.clone(),
            None => {
                self.resolve_unbound_session_physical_target(
                    &store,
                    dispatcher,
                    &thread,
                    Some(&o.principal),
                    crate::tool::ToolExecutionRouting::ThreadTarget,
                )
                .await?
            }
        };
        let target = dispatcher
            .validate_for_tool(
                &id,
                "read",
                &json!({"path":path}).to_string(),
                Some(&o.principal),
                &s.agent,
                &o.context,
                &thread.id,
            )
            .await?;
        let permissions = crate::permission::RequestPermissions::for_execution(
            &self.context_engine,
            key("activation_id")?,
            &s.agent,
            &o.context,
            &o.session,
            Some(&o.principal),
        )
        .await?
        .ok_or("FORK_READ_NO_CALLER")?;
        let profile = self
            .durable_approvals
            .as_ref()
            .ok_or("FORK_READ_FORBIDDEN")?
            .broker
            .profile_for_request(&o.session, permissions.mode)
            .as_ref()
            .clone()
            .with_enforce_protected_paths(true);
        let route = match s.routing.get("read_route") {
            Some(route) => serde_json::from_value(route.clone())?,
            None => ExecutionRouteSnapshot::freeze(&target),
        };
        if !crate::runtime::execution_workspace::current_local_workspace(&route, &target, &profile)
        {
            return Err("FORK_READ_REQUIRES_UNCHANGED_LOCAL_WORKSPACE".into());
        }
        Ok((route, profile))
    }

    pub(crate) async fn fork_file(
        &self,
        s: &Start,
        path: &str,
    ) -> Result<(String, Vec<u8>), DynError> {
        if !s.routing.contains_key("read_route")
            || !s.spec.execution.files.iter().any(|pin| pin.path == path)
        {
            return Err("FORK_READ_FORBIDDEN".into());
        }
        let (_, profile) = self.fork_workspace(s, path).await?;
        let relative = path.to_owned();
        let bytes = tokio::task::spawn_blocking(move || {
            crate::runtime::execution_workspace::read_file(&profile, &relative, None)
        })
        .await??;
        self.fork_workspace(s, path).await?;
        Ok(bytes)
    }

    pub(super) fn launch_fork(&self, record: DelegationRecord) -> Result<(), DynError> {
        let this = self
            .self_ref
            .get()
            .and_then(|w| w.upgrade())
            .ok_or("missing runtime")?;
        tokio::spawn(async move {
            for delay in [0, 100, 500, 2000, 5000] {
                if delay > 0 {
                    tokio::time::sleep(Duration::from_millis(delay)).await;
                }
                if let Err(e) = this.drive_fork(record.clone()).await {
                    tracing::warn!(error=%e,event_code="runtime.fork.unsettled","Sealed delegation needs recovery");
                } else {
                    return;
                }
            }
        });
        Ok(())
    }
    #[cfg(test)]
    pub(crate) async fn drive_fork_for_test(&self, d: DelegationRecord) -> Result<(), DynError> {
        Box::pin(self.drive_fork(d)).await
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
        let start = v.startup(&o, &d.id).await?;
        let private = start.as_ref().is_some_and(Start::private_result);
        let attached = start
            .as_ref()
            .is_some_and(|s| s.routing.get("mode").and_then(|v| v.as_str()) == Some("attached"));
        let run = async {
            let s = start.ok_or("unavailable fork")?;
            if s.owner != o || s.command != d.id {
                return Err::<serde_json::Value, DynError>("fork owner mismatch".into());
            }
            if let Some(result) = v.committed_result(&s).await? {
                return Ok(result);
            }
            let ms = s.deadline - Utc::now().timestamp_millis();
            if ms <= 0 {
                return Err("fork deadline elapsed".into());
            }
            let pending = v.execute_sealed(
                &s,
                &self.context_engine,
                self.client.as_ref(),
                Meter {
                    runtime: self,
                    root: &self.message_attachment_root,
                    limits: self.model_input_config.request_limits(),
                    bus: &self.bus,
                    monitor: self.economics.get().map(AsRef::as_ref),
                },
                |resource| {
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
                },
            );
            match tokio::time::timeout(Duration::from_millis(ms as u64), Box::pin(pending)).await {
                Ok(outcome) => outcome,
                Err(_) => v
                    .committed_result(&s)
                    .await?
                    .ok_or_else(|| "fork deadline elapsed".into()),
            }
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
                    "HISTORY_MODEL_NOT_AUTHORIZED" => "model_not_authorized",
                    "fork route changed" => "model_route_changed",
                    "FORK_READ_VERSION_CHANGED" => "file_version_changed",
                    "FORK_READ_UNAVAILABLE" => "material_unavailable",
                    "FORK_MEDIA_UNSUPPORTED" => "model_media_unsupported",
                    "ambiguous tool request" => "ambiguous_tool_request",
                    "invalid fork tool batch" => "invalid_tool_batch",
                    "tool outside cognitive fork policy" | "tool calls are disabled" => {
                        "tool_not_available"
                    }
                    "fork record budget" => "journal_record_too_large",
                    "FORK_QUOTA_EXCEEDED" => "journal_quota_exceeded",
                    "fork replay mismatch" | "fork journal diverged" => "replay_mismatch",
                    "invalid sealed answer" => "invalid_answer",
                    "incomplete fork response" => "model_response_incomplete",
                    _ => "sealed_execution_failed",
                };
                if attached {
                    if v.record_attached_failure(&o, &d.id, reason).await.is_err() {
                        tracing::warn!(event_code="runtime.fork.missing_diagnostic",delegation_id=%d.id,reason,"Failed to persist fork diagnostic");
                    }
                }
                (
                    "error",
                    json!({"delegation_id":d.id,"status":"failed","reason":reason}).to_string(),
                )
            }
        };
        if private && !attached {
            // Never turn either the answer or an error into a parent signal,
            // a Recall document, a Session reply or a new Activation.
            if let Some(final_status) = v
                .finish_historical(&o, &d, status == "success", &text)
                .await?
            {
                let settled = Event::new(
                    format!("fork_settled_{}", d.id),
                    "System-CognitiveFork".into(),
                    "runtime_ephemeral".into(),
                    "runtime/delegation_settled".into(),
                    [
                        ("context_id".into(), json!(o.context)),
                        ("session_id".into(), json!(o.session)),
                        ("delegation_id".into(), json!(d.id)),
                        ("status".into(), json!(final_status)),
                    ]
                    .into_iter()
                    .collect(),
                );
                let _ = self.bus.publish_ephemeral(settled).await;
            }
            return Ok(());
        }
        let text = if private && status == "success" {
            crate::orchestrator::context::cognitive_version::historical::notice(&d.id).to_string()
        } else {
            text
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
