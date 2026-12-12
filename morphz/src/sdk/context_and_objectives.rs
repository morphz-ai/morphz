use super::errors::{custom_sdk_error, validate_product_page, SdkError, SdkErrorCode, SdkResult};
use super::types::{CreateObjectiveCommand, CreateObjectiveResult};
use super::MorphzSdk;
use crate::context::{Custom, CustomKey, CustomMutation, PutCustomCommand, ThreadCustomManifest};
use crate::event::Event;
use crate::harness::{HarnessBinding, HarnessDescriptor};
use crate::harness_package::HarnessPackage;
use crate::identity::PrincipalAssertion;
use crate::memory::{
    CognitiveContextRecord, ContextCapabilityBindingRecord, ContextUpdate, NewCognitiveContext,
    NewObjective,
};
use crate::orchestrator::context::{
    ContextCommit, ContextTokenBudget, ContextView, MindProjectionAudit,
};
use crate::runtime::{ContextCapabilityBindingUpdate, ContextTokenBudgetUpdate};

impl MorphzSdk {
    /// Explicit integrity audit. This intentionally remains a command rather
    /// than a hot-path status query because it replays immutable Events.
    pub async fn audit_mind_projection(&self, context_id: &str) -> SdkResult<MindProjectionAudit> {
        self.runtime
            .audit_mind_projection(context_id)
            .await
            .map_err(SdkError::internal)
    }

    pub async fn create_context(
        &self,
        context: NewCognitiveContext,
    ) -> SdkResult<CognitiveContextRecord> {
        crate::memory::product_page::validate_title(&context.title)
            .map_err(|e| SdkError::new(SdkErrorCode::InvalidArgument, e.to_string()))?;
        self.runtime
            .create_context(context)
            .await
            .map_err(|error| SdkError::new(SdkErrorCode::Conflict, error.to_string()))
    }

    /// Read only one exact scope. The adapter must authenticate its operator
    /// and authorize private-scope disclosure before calling this trusted API.
    pub async fn get_custom_as_operator(&self, key: &CustomKey) -> SdkResult<Option<Custom>> {
        crate::context::validate_key(key)
            .map_err(|e| SdkError::new(SdkErrorCode::InvalidArgument, e.to_string()))?;
        self.runtime
            .get_custom(key)
            .await
            .map_err(SdkError::internal)
    }

    /// Same trusted-operator/exact-scope boundary as the head read. Returns
    /// the immutable authoring record, including inactive editor preferences.
    pub async fn get_custom_revision_as_operator(
        &self,
        key: &CustomKey,
        revision: u64,
    ) -> SdkResult<Option<Custom>> {
        crate::context::validate_key(key)
            .map_err(|e| SdkError::new(SdkErrorCode::InvalidArgument, e.to_string()))?;
        self.runtime
            .get_custom_revision(key, revision)
            .await
            .map_err(SdkError::internal)
    }

    pub async fn list_custom_as_operator(
        &self,
        agent_id: &str,
        principal_scope: Option<&str>,
        cursor: Option<&str>,
        limit: usize,
    ) -> SdkResult<crate::context::CustomPage> {
        validate_product_page(
            serde_json::to_string(&("custom", agent_id, principal_scope))
                .map_err(SdkError::internal)?,
            cursor,
            limit,
        )?;
        crate::context::validate_key(&CustomKey {
            agent_id: agent_id.into(),
            namespace: "scope".into(),
            principal_scope: principal_scope.map(str::to_owned),
        })
        .map_err(|e| SdkError::new(SdkErrorCode::InvalidArgument, e.to_string()))?;
        self.runtime
            .custom_metadata_page(agent_id, principal_scope, cursor, limit)
            .await
            .map_err(custom_sdk_error)
    }

    /// `actor_authority_id` is supplied by the authenticated trusted adapter,
    /// never accepted from model text or an untrusted JSON actor field.
    pub async fn put_custom_as_operator(
        &self,
        command: PutCustomCommand,
        actor_authority_id: &str,
    ) -> SdkResult<CustomMutation> {
        self.runtime
            .put_custom_as_operator(command, actor_authority_id)
            .await
            .map_err(custom_sdk_error)
    }

    pub async fn get_thread_custom_as_operator(
        &self,
        thread_id: &str,
    ) -> SdkResult<Option<ThreadCustomManifest>> {
        self.runtime
            .thread_custom_as_operator(thread_id)
            .await
            .map_err(custom_sdk_error)
    }

    /// Compiles the same bounded Context Projection used by an Evaluation.
    /// Network adapters must authorize both Context and Session before calling
    /// this trusted-host administrative surface.
    pub async fn context_projection_as_operator(
        &self,
        context_id: &str,
        session_id: &str,
    ) -> SdkResult<ContextView> {
        self.runtime
            .context_projection(context_id, session_id)
            .await
            .map_err(SdkError::internal)
    }

    /// Applies one ordinary version-fenced Context transaction through the
    /// Runtime's sole state boundary. This method does not grant Union or
    /// quorum semantics; applications must validate their own authority before
    /// invoking it.
    pub async fn apply_context_transaction_as_operator(
        &self,
        context_id: &str,
        session_id: &str,
        transaction: &str,
        transaction_id: &str,
    ) -> SdkResult<ContextCommit> {
        self.runtime
            .apply_context_transaction_strict_with_id(
                context_id,
                session_id,
                transaction,
                transaction_id,
            )
            .await
            .map_err(|error| SdkError::new(SdkErrorCode::Conflict, error.to_string()))
    }

    /// Installs one validated, versioned Harness package through the shared
    /// application boundary used by CLI and future HTTP/embedded adapters.
    pub async fn install_harness_package(
        &self,
        package: HarnessPackage,
    ) -> SdkResult<HarnessDescriptor> {
        let descriptor = package.descriptor();
        self.runtime
            .register_harness_package(package)
            .await
            .map_err(|error| SdkError::new(SdkErrorCode::Conflict, error.to_string()))?;
        Ok(descriptor)
    }

    /// Install into this live Runtime's existing registry. The same immutable
    /// catalog, validation and retention rules apply as to offline packages;
    /// this never starts work, restarts workers or rebinds existing work.
    pub async fn install_harness_source(
        &self,
        source: &str,
        expected_artifact_hash: Option<&str>,
    ) -> SdkResult<serde_json::Value> {
        if source.len() > crate::harness_package::MAX_HARNESS_INSTALL_SOURCE_BYTES {
            return Err(SdkError::new(
                SdkErrorCode::ResourceExhausted,
                "Harness source exceeds the installation limit",
            ));
        }
        let package = HarnessPackage::from_source("uploaded.hns", source)
            .map_err(|error| SdkError::new(SdkErrorCode::InvalidArgument, error.to_string()))?;
        if expected_artifact_hash.is_some_and(|expected| expected != package.artifact_hash) {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "Harness artifact hash does not match the supplied source",
            ));
        }
        let artifact_hash = package.artifact_hash.clone();
        let descriptor = self.install_harness_package(package).await?;
        Ok(serde_json::json!({"harness":descriptor,"artifact_hash":artifact_hash}))
    }

    pub fn list_harnesses(&self) -> Vec<HarnessDescriptor> {
        self.runtime.harnesses()
    }

    pub fn retained_harnesses(&self) -> Vec<HarnessDescriptor> {
        self.runtime.retained_harnesses()
    }

    pub fn get_harness(&self, id: &str, version: &str) -> SdkResult<HarnessDescriptor> {
        self.runtime
            .harnesses()
            .into_iter()
            .chain(self.runtime.retained_harnesses())
            .find(|candidate| candidate.id == id && candidate.version == version)
            .ok_or_else(|| {
                SdkError::new(
                    SdkErrorCode::NotFound,
                    format!("Harness '{id}@{version}' is not installed"),
                )
            })
    }

    /// Reads the immutable exact Harness binding that was actually selected
    /// for one Evaluation. This does not substitute an Objective default.
    pub async fn evaluation_harness_binding(
        &self,
        evaluation_id: &str,
    ) -> SdkResult<Option<HarnessBinding>> {
        self.runtime
            .evaluation_harness_binding(evaluation_id)
            .await
            .map_err(SdkError::internal)
    }

    /// Creates one Objective through the same principal-aware application
    /// boundary used by CLI and HTTP. When a Harness is requested, the
    /// Objective row and immutable exact-version binding commit atomically.
    pub async fn create_objective(
        &self,
        principal: &PrincipalAssertion,
        mut command: CreateObjectiveCommand,
    ) -> SdkResult<CreateObjectiveResult> {
        command
            .model_selection
            .normalize()
            .map_err(|error| SdkError::new(SdkErrorCode::InvalidArgument, error))?;
        let coordinator = self
            .authorize_session(&principal.principal_id, &command.coordinator_session_id)
            .await?;
        command.model_selection = self
            .runtime
            .validate_task_model_selection(
                command.model_selection,
                coordinator.model_alias.as_deref(),
            )
            .await
            .map_err(|error| SdkError::new(SdkErrorCode::InvalidArgument, error.to_string()))?;
        let delivery_session_id = command
            .delivery_session_id
            .as_deref()
            .unwrap_or(&command.coordinator_session_id);
        let delivery = self
            .authorize_session(&principal.principal_id, delivery_session_id)
            .await?;
        if coordinator.context_id != delivery.context_id {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "an Objective's coordinator and delivery Sessions must belong to the same Context",
            ));
        }
        if coordinator.agent_id != delivery.agent_id {
            return Err(SdkError::new(
                SdkErrorCode::InvalidArgument,
                "an Objective's coordinator and delivery Sessions must belong to the same Agent",
            ));
        }
        let objective = NewObjective {
            model_alias: command.model_selection.model,
            reasoning_effort: command.model_selection.reasoning_effort,
            id: command.id.clone(),
            agent_id: coordinator.agent_id.clone(),
            context_id: coordinator.context_id.clone(),
            coordinator_session_id: coordinator.id.clone(),
            delivery_session_id: delivery.id,
            parent_objective_id: command.parent_objective_id,
            source_event_id: command.source_event_id.clone(),
            initiating_principal_id: Some(principal.principal_id.clone()),
            stated_objective: command.stated_objective.clone(),
            token_budget: command.token_budget,
        };
        let source_event = Event::new(
            command.source_event_id,
            principal.principal_id.clone(),
            "objective_request".to_string(),
            "objective/requested".to_string(),
            [
                (
                    "context_id".to_string(),
                    serde_json::json!(coordinator.context_id),
                ),
                ("session_id".to_string(), serde_json::json!(coordinator.id)),
                (
                    "principal_id".to_string(),
                    serde_json::json!(principal.principal_id),
                ),
                (
                    "requested_objective_id".to_string(),
                    serde_json::json!(command.id),
                ),
                (
                    "source_origin".to_string(),
                    serde_json::json!(command.source_origin.as_str()),
                ),
                (
                    "text".to_string(),
                    serde_json::json!(command.stated_objective),
                ),
            ]
            .into_iter()
            .collect(),
        );
        match command.harness {
            Some(harness) => {
                let (objective, harness_binding) = self
                    .runtime
                    .create_objective_with_harness_and_initial_events(
                        objective,
                        &harness.id,
                        &harness.version,
                        vec![source_event],
                    )
                    .await
                    .map_err(|error| {
                        SdkError::new(SdkErrorCode::InvalidArgument, error.to_string())
                    })?;
                Ok(CreateObjectiveResult {
                    objective,
                    harness_binding: Some(harness_binding),
                })
            }
            None => self
                .runtime
                .create_objective_with_initial_events(objective, vec![source_event])
                .await
                .map(|objective| CreateObjectiveResult {
                    objective,
                    harness_binding: None,
                })
                .map_err(|error| SdkError::new(SdkErrorCode::Conflict, error.to_string())),
        }
    }

    pub async fn update_context(
        &self,
        context_id: &str,
        update: ContextUpdate,
    ) -> SdkResult<CognitiveContextRecord> {
        self.runtime
            .update_context(context_id, update)
            .await
            .map_err(|error| SdkError::new(SdkErrorCode::Conflict, error.to_string()))?
            .ok_or_else(|| {
                SdkError::new(
                    SdkErrorCode::NotFound,
                    format!("Context '{context_id}' does not exist"),
                )
            })
    }

    pub async fn context_token_budget(&self, context_id: &str) -> SdkResult<ContextTokenBudget> {
        self.context_token_budget_for_model(context_id, None).await
    }

    pub async fn context_token_budget_for_model(
        &self,
        context_id: &str,
        model: Option<&str>,
    ) -> SdkResult<ContextTokenBudget> {
        if self
            .runtime
            .get_context(context_id)
            .await
            .map_err(SdkError::internal)?
            .is_none()
        {
            return Err(SdkError::new(
                SdkErrorCode::NotFound,
                format!("Context '{context_id}' does not exist"),
            ));
        }
        self.runtime
            .context_token_budget_for_model(context_id, model)
            .await
            .map_err(SdkError::internal)
    }

    pub async fn context_token_budget_for_session(
        &self,
        context_id: &str,
        session_id: &str,
    ) -> SdkResult<ContextTokenBudget> {
        self.context_token_budget_for_session_model(context_id, session_id, None)
            .await
    }

    pub async fn context_token_budget_for_session_model(
        &self,
        context_id: &str,
        session_id: &str,
        model_override: Option<&str>,
    ) -> SdkResult<ContextTokenBudget> {
        self.runtime
            .context_token_budget_for_session_model(context_id, session_id, model_override)
            .await
            .map_err(SdkError::internal)
    }

    pub async fn update_context_token_budget(
        &self,
        context_id: &str,
        requested_hard_token_limit: Option<u64>,
        expected_revision: u64,
    ) -> SdkResult<ContextTokenBudgetUpdate> {
        self.runtime
            .update_context_token_budget(context_id, requested_hard_token_limit, expected_revision)
            .await
            .map_err(SdkError::internal)
    }

    pub async fn context_capability_binding(
        &self,
        context_id: &str,
        capability_id: &str,
    ) -> SdkResult<Option<ContextCapabilityBindingRecord>> {
        self.runtime
            .context_capability_binding(context_id, capability_id)
            .await
            .map_err(SdkError::internal)
    }

    pub async fn update_context_capability_binding(
        &self,
        context_id: &str,
        capability_id: &str,
        enabled: bool,
        expected_revision: u64,
    ) -> SdkResult<ContextCapabilityBindingUpdate> {
        self.runtime
            .update_context_capability_binding(
                context_id,
                capability_id,
                enabled,
                expected_revision,
            )
            .await
            .map_err(SdkError::internal)
    }
}
