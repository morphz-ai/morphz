use super::*;

pub struct MorphzRuntimeBuilder {
    pub(in crate::runtime) config: AppConfig,
    pub(in crate::runtime) client: Arc<dyn Client>,
    pub(in crate::runtime) database_path: Option<String>,
    pub(in crate::runtime) store: Option<Arc<dyn RuntimeStore>>,
    pub(in crate::runtime) storage_label: Option<String>,
    pub(in crate::runtime) identity: RuntimeIdentity,
    pub(in crate::runtime) tool_policy: RuntimeToolPolicy,
    pub(in crate::runtime) approval_provider: Option<Arc<dyn ApprovalProvider>>,
    pub(in crate::runtime) reviewer_client: Option<Arc<dyn Client>>,
    pub(in crate::runtime) identity_provider: Option<Arc<dyn IdentityProvider>>,
    pub(in crate::runtime) principal_first_seen_cues: bool,
    pub(in crate::runtime) secret_store: Option<Arc<SecretStore>>,
    pub(in crate::runtime) provider_auth_registry:
        Option<crate::provider::auth::AuthAdapterRegistry>,
    pub(in crate::runtime) execution_target_backends:
        Vec<Arc<dyn crate::execution_target::ExecutionTargetBackend>>,
    pub(in crate::runtime) harness_packages: Vec<HarnessPackage>,
    pub(in crate::runtime) extra_tools: Vec<Arc<dyn Tool>>,
    read_sources: Vec<Arc<dyn crate::tool::resource_read::ReadSource>>,
    search_sources: Vec<Arc<dyn crate::tool::resource_search::SearchSource>>,
    read_decoders: Vec<Arc<dyn crate::tool::resource_read::ReadDecoder>>,
    pub(in crate::runtime) session_io: crate::session_io::Registry,
}

impl MorphzRuntimeBuilder {
    /// Install trusted host format definitions; inputs cannot mutate this registry.
    pub fn session_io_registry(mut self, registry: crate::session_io::Registry) -> Self {
        self.session_io = registry;
        self
    }

    pub fn new(config: AppConfig, client: Arc<dyn Client>) -> Self {
        let session_io = crate::session_io::Registry::default();
        Self {
            database_path: None,
            store: None,
            storage_label: None,
            identity: RuntimeIdentity::default(),
            tool_policy: RuntimeToolPolicy::from_environment(),
            approval_provider: None,
            reviewer_client: None,
            identity_provider: None,
            principal_first_seen_cues: false,
            secret_store: None,
            provider_auth_registry: None,
            execution_target_backends: Vec::new(),
            harness_packages: Vec::new(),
            extra_tools: Vec::new(),
            read_sources: Vec::new(),
            search_sources: Vec::new(),
            read_decoders: Vec::new(),
            session_io,
            config,
            client,
        }
    }

    pub fn database_path(mut self, path: impl Into<String>) -> Self {
        self.database_path = Some(path.into());
        self
    }

    /// Inject one complete durable authority. The label is safe operator-facing
    /// identity (for example `postgres:production`), never a credential URL.
    pub fn store(mut self, label: impl Into<String>, store: Arc<dyn RuntimeStore>) -> Self {
        self.store = Some(store);
        self.storage_label = Some(label.into());
        self
    }

    pub fn identity(mut self, identity: RuntimeIdentity) -> Self {
        self.identity = identity;
        self
    }

    pub fn tool_policy(mut self, policy: RuntimeToolPolicy) -> Self {
        self.tool_policy = policy;
        self
    }

    pub fn approval_provider(mut self, provider: Arc<dyn ApprovalProvider>) -> Self {
        self.approval_provider = Some(provider);
        self
    }

    /// Injects the model client used exclusively by the built-in automatic
    /// permission reviewer. Normal hosts use
    /// `permissions.auto_review_model`; this hook is for embedded runtimes and
    /// deterministic tests.
    pub fn reviewer_client(mut self, client: Arc<dyn Client>) -> Self {
        self.reviewer_client = Some(client);
        self
    }

    pub fn identity_provider(mut self, provider: Arc<dyn IdentityProvider>) -> Self {
        self.identity_provider = Some(provider);
        self
    }

    /// Presents a durable first-interaction cue on the first authenticated
    /// message from each Principal in a Cognitive Context. Trusted Gateway
    /// hosts enable this by default; embedded SDK hosts may opt in explicitly.
    pub fn principal_first_seen_cues(mut self, enabled: bool) -> Self {
        self.principal_first_seen_cues = enabled;
        self
    }

    /// Injects a secret authority. Public services and Edge hosts can provide
    /// Vault/KMS/target-local backends without changing the tool or HTTP API.
    pub fn secret_store(mut self, secret_store: Arc<SecretStore>) -> Self {
        self.secret_store = Some(secret_store);
        self
    }

    /// Replaces the built-in OAuth adapter catalog. This is primarily useful
    /// for embedding hosts and deterministic integration tests; normal CLI and
    /// Dashboard builds keep the Runtime's built-in adapters.
    pub fn provider_auth_registry(
        mut self,
        registry: crate::provider::auth::AuthAdapterRegistry,
    ) -> Self {
        self.provider_auth_registry = Some(registry);
        self
    }

    /// Adds a physical execution transport without coupling the SDK or model
    /// tool surface to its implementation (Edge Node, managed SSH, cloud
    /// worker, and so on).
    pub fn execution_target_backend(
        mut self,
        backend: Arc<dyn crate::execution_target::ExecutionTargetBackend>,
    ) -> Self {
        self.execution_target_backends.push(backend);
        self
    }

    /// Installs one normalized `.hns` package into the Runtime catalog during
    /// build. Registration is exact-version and content-addressed; a different
    /// artifact may not reuse an existing `(id, version)`.
    pub fn harness_package(mut self, package: HarnessPackage) -> Self {
        self.harness_packages.push(package);
        self
    }

    /// Registers an embedding-host tool before the local Execution Target is
    /// materialized. This keeps benchmark/domain adapters on the ordinary
    /// durable Tool -> ExecutionJob path without adding them to Morphz's
    /// built-in product tool catalog.
    pub fn extra_tool(mut self, tool: Arc<dyn Tool>) -> Self {
        self.extra_tools.push(tool);
        self
    }

    /// Registers an embedding-host resource source, exposed through native
    /// read only. Project configuration and model arguments cannot register it.
    pub fn read_source(mut self, source: Arc<dyn crate::tool::resource_read::ReadSource>) -> Self {
        self.read_sources.push(source);
        self
    }

    /// Registers a trusted public search source, never an Agent-supplied endpoint.
    pub fn search_source(
        mut self,
        source: Arc<dyn crate::tool::resource_search::SearchSource>,
    ) -> Self {
        self.search_sources.push(source);
        self
    }

    /// Registers a decoder for an additional format, independent of resource
    /// source. It receives bytes opened by the current Read authorization.
    pub fn read_decoder(
        mut self,
        decoder: Arc<dyn crate::tool::resource_read::ReadDecoder>,
    ) -> Self {
        self.read_decoders.push(decoder);
        self
    }

    pub async fn build(self) -> Result<MorphzRuntime, RuntimeError> {
        Box::pin(self.build_inner()).await
    }

    #[allow(unused_mut)] // Cognitive Coordination rewrites the Mesh participant route when compiled.
    async fn build_inner(mut self) -> Result<MorphzRuntime, RuntimeError> {
        crate::experimental::require_all_enabled_compiled(&self.config.experimental.enabled)?;
        for descriptor in &self.config.session_io.formats {
            self.session_io.register(descriptor.clone())?;
        }
        let database_path = self
            .database_path
            .unwrap_or_else(|| self.config.storage.sqlite.path.clone());
        let mut permission_config = self.config.permissions.clone();
        // Resolve after database_path and store overrides. Hosts supplying their
        // own store must never accidentally open an unrelated native ledger.
        let native_sqlite = self.store.is_none()
            && self.config.storage.backend == StorageBackend::Sqlite
            && database_path != ":memory:";
        let supports_versions = native_sqlite
            || (self.store.is_none() && self.config.storage.backend == StorageBackend::Postgres);
        let record = self
            .config
            .storage
            .cognitive_versions
            .unwrap_or(supports_versions);
        let mut versions = None;
        if record && !supports_versions {
            return Err(
                "Cognitive versions require a native file-backed SQLite or PostgreSQL store".into(),
            );
        }
        if native_sqlite {
            let database_path = absolute_runtime_path(&database_path);
            let mut paths = vec![
                database_path.clone(),
                PathBuf::from(format!("{}-wal", database_path.to_string_lossy())),
                PathBuf::from(format!("{}-shm", database_path.to_string_lossy())),
            ];
            // Continue protecting old ledgers even while recording is disabled.
            for suffix in ["", "-wal", "-shm", "-journal"] {
                paths.push(PathBuf::from(format!(
                    "{}.versions.sqlite{suffix}",
                    database_path.to_string_lossy()
                )));
            }
            for protected in paths {
                let protected = protected.to_string_lossy().into_owned();
                if !permission_config.protected_paths.contains(&protected) {
                    permission_config.protected_paths.push(protected);
                }
            }
        }
        let identity_provider = self.identity_provider.unwrap_or_else(|| {
            Arc::new(StaticIdentityProvider::new(PrincipalAssertion {
                principal_id: self.identity.principal_id.clone(),
                provider_id: RUNTIME_DEFAULT_IDENTITY_PROVIDER_ID.to_string(),
                assurance: "local-process".to_string(),
                display_name: None,
            })) as Arc<dyn IdentityProvider>
        });
        let secret_store = match self.secret_store {
            Some(secret_store) => secret_store,
            None => Arc::new(SecretStore::native_default()?),
        };
        let bus = Arc::new(
            InMemoryEventBus::with_concurrency_limit(
                self.config.orchestrator.event_bus.max_in_flight,
            )
            .with_session_io(true),
        );
        let observability = Arc::new(crate::observability::Observability::default());
        // Keep the initial local binding out of the public/remote Target
        // registration API. Only the native store opened by this builder
        // may adopt the placeholder inserted during database initialization.
        enum NativeBootstrap {
            Sqlite(Arc<SqliteStore>),
            Postgres(Arc<PostgresStore>),
        }
        let mut native_bootstrap = None;
        let (store, sqlite_database_path, storage_label): (
            Arc<dyn RuntimeStore>,
            Option<String>,
            String,
        ) = match self.store {
            Some(store) => (
                store,
                None,
                self.storage_label
                    .unwrap_or_else(|| "injected-runtime-store".to_string()),
            ),
            None => match self.config.storage.backend {
                StorageBackend::Sqlite => {
                    let mut sqlite_store = SqliteStore::new_for_runtime(
                        &database_path,
                        &self.config.storage.sqlite,
                        true,
                    )
                    .await?;
                    if record {
                        sqlite_store.version_workspace =
                            crate::orchestrator::context::cognitive_version::Workspace::new(
                                &self.config,
                            );
                        versions = Some(
                            Versions::sqlite(
                                sqlite_store.pool(),
                                std::path::Path::new(&database_path),
                                sqlite_store.version_workspace.clone(),
                            )
                            .await?,
                        );
                    }
                    let sqlite_store = Arc::new(sqlite_store);
                    native_bootstrap = Some(NativeBootstrap::Sqlite(Arc::clone(&sqlite_store)));
                    (
                        sqlite_store,
                        Some(database_path.clone()),
                        format!(
                            "sqlite:{database_path}:{}",
                            self.config.storage.cognitive_store.as_str()
                        ),
                    )
                }
                StorageBackend::Postgres => {
                    let url_env = self.config.storage.postgres.url_env.trim();
                    if url_env.is_empty() {
                        return Err("storage.postgres.url_env must not be empty".into());
                    }
                    let database_url = std::env::var(url_env).map_err(|_| {
                        format!(
                            "PostgreSQL Storage was selected, but environment variable '{url_env}' does not exist or is not valid Unicode"
                        )
                    })?;
                    let mut store = PostgresStore::new_for_runtime(
                        &database_url,
                        self.config.storage.postgres.max_connections,
                        Arc::clone(&observability),
                        true,
                    )
                    .await?;
                    if record {
                        store.version_workspace =
                            crate::orchestrator::context::cognitive_version::Workspace::new(
                                &self.config,
                            );
                        versions = Some(
                            Versions::postgres(store.pool(), store.version_workspace.clone())
                                .await?,
                        );
                    }
                    let store = Arc::new(store);
                    native_bootstrap = Some(NativeBootstrap::Postgres(Arc::clone(&store)));
                    (
                        store,
                        None,
                        format!(
                            "postgres:env:{url_env}:{}",
                            self.config.storage.cognitive_store.as_str()
                        ),
                    )
                }
            },
        };
        if self.config.storage.retention.enabled {
            let now = chrono::Utc::now();
            let edge_credential_age = i64::try_from(
                self.config
                    .storage
                    .retention
                    .expired_edge_credential_age
                    .as_secs(),
            )?;
            let policy = TransientStorageRetention {
                expired_edge_credentials_before: now
                    - chrono::Duration::seconds(edge_credential_age),
                batch_limit: self.config.storage.retention.startup_batch_limit,
            };
            match store.prune_transient_storage(policy).await {
                Ok(report) => tracing::debug!(
                    expired_pairing_codes_deleted = report.expired_pairing_codes_deleted,
                    expired_challenges_deleted = report.expired_challenges_deleted,
                    event_code = "runtime.storage.transient_retention_completed",
                    "Bounded transient storage retention completed"
                ),
                Err(error) => tracing::warn!(
                    error = %error,
                    event_code = "runtime.storage.transient_retention_failed",
                    "Transient storage retention failed; durable Runtime startup will continue"
                ),
            }
        }
        #[cfg(feature = "experimental-cognitive-coordination")]
        if self
            .config
            .experimental
            .enabled
            .contains(crate::experimental::COGNITIVE_COORDINATION)
            && self
                .config
                .experimental
                .cognitive_coordination
                .mesh
                .is_some()
        {
            let participant = self
                .config
                .experimental
                .cognitive_coordination
                .participant
                .get_or_insert_with(crate::config::CognitiveCoordinationParticipantConfig::default);
            participant.agent_id = self.identity.agent_id.clone();
            participant.context_id = self.identity.context_id.clone();
            participant.session_id.clear();
        }
        self.client.attach_provider_account_state_store(
            Arc::clone(&store) as Arc<dyn crate::memory::ProviderAccountStateStore>
        );
        self.client.attach_agent_provider_binding_store(
            Arc::clone(&store) as Arc<dyn AgentProviderBindingStore>
        );
        let provider_auth_manager = match self.provider_auth_registry {
            Some(registry) => crate::provider::auth::ProviderAuthManager::new_with_registry(
                self.config.auth_accounts.clone(),
                Arc::clone(&secret_store),
                Arc::clone(&store) as Arc<dyn crate::memory::ProviderAccountStateStore>,
                registry,
            ),
            None => crate::provider::auth::ProviderAuthManager::new(
                self.config.auth_accounts.clone(),
                Arc::clone(&secret_store),
                Arc::clone(&store) as Arc<dyn crate::memory::ProviderAccountStateStore>,
            ),
        };
        let provider_auth_manager = Arc::new(provider_auth_manager);
        self.client
            .attach_provider_auth_manager(Arc::clone(&provider_auth_manager));
        let harness_registry = Arc::new(DomainHarnessRegistry::default());
        for package in load_persisted_harness_packages(store.as_ref()).await? {
            harness_registry.register_package(package)?;
        }
        for package in self.harness_packages {
            persist_harness_package(store.as_ref(), &package).await?;
            harness_registry.register_package(package)?;
        }
        if let Err(error) = collect_unused_harnesses(store.as_ref(), &harness_registry).await {
            tracing::warn!(%error,
                event_code = "runtime.harness.collection_failed",
                "Harness collection deferred at startup; installed executables preserved");
        }
        let model_context_capacity = Arc::new(RwLock::new(resolve_model_context_capacity(
            &self.config,
            &self.config.llm.model,
        )));
        let model_context_capacities =
            Arc::new(RwLock::new(resolve_model_context_capacities(&self.config)));
        let provider_catalog_config = self.config.clone();
        let model_prompt_token_limit_overrides = RwLock::new(HashMap::new());
        let versions = versions.map(Arc::new);
        let context_engine = Arc::new(
            ContextEngine::new(
                Arc::clone(&store) as Arc<dyn EventStore>,
                self.config.orchestrator.clone(),
            )
            .with_observability(Arc::clone(&observability))
            .with_versions(versions.clone())
            .with_typed_chat(true)
            .with_session_store(Arc::clone(&store) as Arc<dyn SessionStore>)
            .with_capability_binding_store(
                Arc::clone(&store) as Arc<dyn crate::memory::ContextCapabilityBindingStore>
            )
            .with_work_assignment_store(
                Arc::clone(&store) as Arc<dyn crate::memory::WorkAssignmentStore>
            )
            .with_runtime_snapshot_store(
                Arc::clone(&store) as Arc<dyn crate::memory::ContextRuntimeSnapshotStore>
            )
            .with_principal_first_seen_cues(self.principal_first_seen_cues)
            .with_model_context_capacity(Arc::clone(&model_context_capacity))
            .with_model_context_capacities(Arc::clone(&model_context_capacities))
            .with_evaluation_model_policy(
                self.config.llm.model.clone(),
                self.config.llm.allowed_evaluation_models.clone(),
            )
            .with_task_model_capabilities(&self.config)
            .with_context_store(Arc::clone(&store) as Arc<dyn crate::memory::ContextStore>)
            .with_session_projection_store(
                Arc::clone(&store) as Arc<dyn crate::memory::SessionProjectionStore>
            )
            .with_recall_projection_store(Arc::clone(&store) as Arc<dyn RecallProjectionStore>)
            .with_cognitive_clock_store(
                Arc::clone(&store) as Arc<dyn crate::memory::CognitiveClockStore>
            )
            .with_objective_store(Arc::clone(&store) as Arc<dyn ObjectiveStore>)
            .with_execution_job_store(
                Arc::clone(&store) as Arc<dyn crate::memory::ExecutionJobStore>
            )
            .with_execution_target_store(
                Arc::clone(&store) as Arc<dyn crate::memory::ExecutionTargetStore>
            )
            .with_execution_target_authorization_store(
                Arc::clone(&store) as Arc<dyn crate::memory::ExecutionTargetAuthorizationStore>
            )
            .with_worker_coordination_mode(store.worker_coordination_mode()),
        );
        let human_approval_hub = HumanApprovalHub::default();
        let mut permission_profile = PermissionProfile::from_config(&permission_config)?;
        if !self.config.execution_targets.local_enabled
            && self
                .config
                .execution_targets
                .local_artifact_transfer_enabled
        {
            permission_profile = permission_profile.confine_to_workspace();
        }
        let permission_profile = Arc::new(permission_profile);
        if permission_profile.sandbox_mode == SandboxMode::DangerFullAccess {
            tracing::warn!(event_code = "runtime.permissions.full_access_enabled", "Full access is enabled: file tools and Shell are not restricted by workspace or operating-system sandbox boundaries");
        }
        // Session-level permission presets may switch to automatic approval
        // even when the Runtime starts in human-approval or full-access mode.
        // Keep both reviewer routes available for the Runtime's lifetime.
        let separate_reviewer_client = if self.approval_provider.is_none() {
            match self.reviewer_client {
                Some(client) => Some(client),
                None => match permission_profile.auto_review_model.as_deref() {
                    Some(model) => {
                        let (client, selected) =
                            build_configured_client(&self.config, None, Some(model))?;
                        tracing::info!(
                            route = model,
                            provider = %selected.id,
                            physical_model = %selected.model,
                            event_code = "runtime.auto_review.route_selected",
                            "Auto-review is using an independent Model Route"
                        );
                        Some(client)
                    }
                    None => None,
                },
            }
        } else {
            None
        };
        if let Some(client) = separate_reviewer_client.as_ref() {
            client.attach_provider_account_state_store(
                Arc::clone(&store) as Arc<dyn crate::memory::ProviderAccountStateStore>
            );
            client.attach_agent_provider_binding_store(
                Arc::clone(&store) as Arc<dyn AgentProviderBindingStore>
            );
            client.attach_provider_auth_manager(Arc::clone(&provider_auth_manager));
        }
        let auto_review_client = separate_reviewer_client
            .as_ref()
            .cloned()
            .unwrap_or_else(|| Arc::clone(&self.client));
        let built_in_auto_review_provider = if self.approval_provider.is_none() {
            let store = Arc::clone(&store) as Arc<dyn EventStore>;
            Some(Arc::new(if separate_reviewer_client.is_some() {
                AiAutoReviewProvider::new(auto_review_client, store)
            } else {
                AiAutoReviewProvider::following_request_model(auto_review_client, store)
            }))
        } else {
            None
        };
        let durable_human_decisions = self.approval_provider.is_none();
        let (automatic_approval, human_approval) = match self.approval_provider {
            Some(provider) => (Arc::clone(&provider), provider),
            None => {
                let human_review: Arc<dyn ApprovalProvider> = Arc::new(HumanApprovalProvider::new(
                    human_approval_hub.clone(),
                    Arc::clone(&store) as Arc<dyn ApprovalStore>,
                ));
                let automatic_review: Arc<dyn ApprovalProvider> = built_in_auto_review_provider
                    .as_ref()
                    .cloned()
                    .expect("built-in auto reviewer must exist");
                (automatic_review, human_review)
            }
        };
        let permissions = Arc::new(PermissionBroker::new_with_reviewers(
            permission_profile,
            automatic_approval,
            human_approval,
        ));
        // Evaluation leases are failure detectors, not model/tool wall-clock
        // budgets. Healthy long-running work renews this short lease; a dead
        // worker must not strand an Objective for the model hard timeout.
        let objective_lease_secs = self
            .config
            .orchestrator
            .objective_evaluation_lease_secs
            .max(3);
        let objective_evaluations = Arc::new(ObjectiveEvaluationRegistry::default());
        let timer_engine = Arc::new(TimerEngine::new(Arc::clone(&store) as Arc<dyn TimerStore>));
        let scheduler_kernel = Arc::new(SchedulerKernel::new(
            Arc::clone(&store) as Arc<dyn RuntimeStore>
        ));
        let execution_jobs = Arc::new(
            ExecutionJobManager::new(Arc::clone(&store) as Arc<dyn ExecutionJobStore>)
                .with_scheduler_kernel(Arc::clone(&scheduler_kernel)),
        );
        let objective_supervisor = Arc::new(
            ObjectiveSupervisor::new(
                Arc::clone(&store) as Arc<dyn ObjectiveStore>,
                Arc::clone(&store) as Arc<dyn EventStore>,
                Arc::clone(&bus),
                Arc::clone(&objective_evaluations),
                Arc::clone(&timer_engine),
                std::time::Duration::from_secs(objective_lease_secs),
            )
            .with_execution_job_store(Arc::clone(&store) as Arc<dyn ExecutionJobStore>)
            .with_delegation_store(Arc::clone(&store) as Arc<dyn crate::memory::DelegationStore>)
            .with_thread_store(Arc::clone(&store) as Arc<dyn crate::memory::ThreadStore>)
            .with_session_store(Arc::clone(&store) as Arc<dyn crate::memory::SessionDirectoryStore>)
            .with_thread_group_store(Arc::clone(&store) as Arc<dyn crate::memory::ThreadGroupStore>)
            .with_activation_store(Arc::clone(&store) as Arc<dyn crate::memory::ActivationStore>)
            .with_scheduler_dependency_store(
                Arc::clone(&store) as Arc<dyn crate::scheduler::SchedulerDependencyStore>
            )
            .with_scheduler_kernel(Arc::clone(&scheduler_kernel)),
        );
        objective_supervisor.register_timer_handlers()?;
        let registry = Arc::new(Registry::new());
        let mut catalog = ApplicationTools {
            registry: &registry,
            selection: &self.config.tools,
            available: Default::default(),
        };
        let thread_scheduler = Arc::new(ThreadScheduler::new(
            Arc::clone(&bus),
            Arc::clone(&store) as Arc<dyn SessionStore>,
            Arc::clone(&store) as Arc<dyn EventStore>,
            Arc::clone(&timer_engine),
        ));
        thread_scheduler.register_timer_handler()?;
        let background_scheduler = Arc::new(
            BackgroundTaskScheduler::new_with_execution_jobs(
                Arc::clone(&bus),
                Arc::clone(&store) as Arc<dyn EventStore>,
                Arc::clone(&timer_engine),
                Arc::clone(&execution_jobs),
            )
            .with_session_store(Arc::clone(&store) as Arc<dyn SessionStore>),
        );
        background_scheduler.register_timer_handler()?;
        #[cfg(feature = "experimental-cognitive-coordination")]
        let cognitive_coordination_network = if let Ok(permit) =
            crate::experimental::require_enabled(
                &self.config.experimental.enabled,
                crate::experimental::COGNITIVE_COORDINATION,
            ) {
            let coordination = &self.config.experimental.cognitive_coordination;
            if coordination.participant.is_some() || coordination.mesh.is_some() {
                match crate::experimental::cognitive_coordination_network::CognitiveCoordinationNetworkService::new_with_secret_store(
                    permit,
                    self.config
                        .experimental
                        .cognitive_coordination
                        .clone(),
                    secret_store.as_ref(),
                ) {
                    Ok(service) => Some(Arc::new(service.with_assignment_store(
                        Arc::clone(&store) as Arc<dyn crate::memory::WorkAssignmentStore>,
                    ))),
                    Err(error) => {
                        tracing::warn!(
                            error = %error,
                            event_code = "runtime.cognitive_coordination.initialization_deferred",
                            "Cognitive Coordination is unavailable for this process; local Runtime startup will continue"
                        );
                        None
                    }
                }
            } else {
                None
            }
        } else {
            None
        };
        let eval_callable_tools = if self.tool_policy.context_only {
            Vec::new()
        } else {
            self.config.orchestrator.eval_callable_tools.clone()
        };
        let thread_control = Arc::new(crate::thread_control::ThreadControlTool::default());
        catalog.register(thread_control.clone());
        let computer = Arc::new(crate::computer_use::Computer::default());
        let terminals =
            crate::terminal::TerminalManager::new(Arc::clone(&store), Arc::clone(&permissions));
        if !self.tool_policy.context_only {
            catalog.register(Arc::new(crate::computer_use::ComputerTool {
                manager: Arc::clone(&computer),
                permissions: Arc::clone(&permissions),
            }));
            catalog.register(Arc::new(crate::terminal::TerminalTool::new(Arc::clone(
                &terminals,
            ))));
        }
        let read_decoders = crate::tool::resource_read::Decoders::new(self.read_decoders)?;
        let search_sources = crate::tool::resource_search::Sources::new(self.search_sources)?;
        let registered_search = !search_sources.is_empty() && !self.tool_policy.context_only;
        register_default_tools(DefaultToolDependencies {
            catalog: &mut catalog,
            context_engine: &context_engine,
            objective_supervisor: &objective_supervisor,
            objective_evaluations: &objective_evaluations,
            harness_registry: &harness_registry,
            event_store: &(Arc::clone(&store) as Arc<dyn EventStore>),
            capability_binding_store: Arc::clone(&store)
                as Arc<dyn crate::memory::ContextCapabilityBindingStore>,
            thread_store: Arc::clone(&store) as Arc<dyn crate::memory::ThreadStore>,
            target_store: Arc::clone(&store) as Arc<dyn ExecutionTargetStore>,
            target_authorizations: Arc::clone(&store)
                as Arc<dyn crate::memory::ExecutionTargetAuthorizationStore>,
            permissions: &permissions,
            read_sources: crate::tool::resource_read::Sources::new(self.read_sources)?,
            search_sources,
            read_decoders: read_decoders.clone(),
            bus: &bus,
            thread_scheduler: &thread_scheduler,
            scheduler_kernel: &scheduler_kernel,
            background_scheduler: &background_scheduler,
            secret_store: &secret_store,
            config: &self.config,
            policy: self.tool_policy,
            #[cfg(feature = "experimental-cognitive-coordination")]
            cognitive_coordination_network: cognitive_coordination_network.clone(),
        })?;
        // The frozen Session IO route owns delivery, independent of the
        // application's workspace catalog.
        registry.register(Arc::new(
            crate::session_io::output::DeliverMessageTool::new(
                Arc::clone(&store),
                Arc::clone(&bus),
                self.session_io.limits.clone(),
                self.config.background_task.artifact_dir.clone().into(),
                self.config.model_input.import_limits(),
            ),
        ));
        for tool in self.extra_tools {
            let tool = tool.bind_runtime_permissions(&permissions).unwrap_or(tool);
            catalog.register(tool);
        }
        // Register eval only after the complete default and extension Registry
        // exists. Registry snapshots Tool definitions at registration time, so
        // this keeps its advertised callable surface identical to admission.
        catalog.register(Arc::new(crate::sexpr_eval::EvalTool::registered(
            &registry,
            eval_callable_tools,
        )));
        catalog.register(Arc::new(crate::execution_target::ListTargetsTool::new(
            Arc::clone(&store) as Arc<dyn ExecutionTargetStore>,
        )));
        catalog.register(Arc::new(crate::execution_target::InspectTargetTool::new(
            Arc::clone(&store) as Arc<dyn ExecutionTargetStore>,
        )));
        let runtime_managed_ssh_endpoints = Arc::new(std::sync::RwLock::new(HashMap::new()));
        let runtime_managed_ssh_provisioner =
            crate::execution_target::RuntimeManagedSshProvisioner::new(
                Arc::clone(&store) as Arc<dyn ExecutionTargetStore>,
                Arc::clone(&runtime_managed_ssh_endpoints),
                Arc::clone(&secret_store),
                self.identity.principal_id.clone(),
                permissions.policy_digest(),
            );
        catalog.register(Arc::new(
            crate::execution_target::ResolveTargetTool::new(
                Arc::clone(&store) as Arc<dyn ExecutionTargetStore>
            )
            .with_runtime_managed_ssh(runtime_managed_ssh_provisioner.clone()),
        ));
        self.config.tools.validate(&catalog.available)?;
        if self.config.tools.profile.is_some()
            || !self.config.tools.exclude.is_empty()
            || self.tool_policy.coding_eval
        {
            let mut enabled = catalog.available;
            enabled.retain(|name| registry.get(name).is_some());
            if !self.tool_policy.coding_eval {
                enabled.insert(crate::user_input::TOOL_NAME.to_string());
            }
            context_engine
                .tool_guidance
                .set(crate::orchestrator::tool_guidance::ToolGuidance::new(
                    enabled,
                ))
                .map_err(|_| "Application tool guidance already bound")?;
        }
        let registered_search = registered_search && registry.get("search").is_some();
        let workspace_root = permissions
            .profile()
            .workspace_root
            .to_str()
            .map(str::to_string);
        let mut local_target = crate::execution_target::local_default_registration(
            workspace_root,
            registry.physical_tool_names(),
            permissions.policy_digest(),
        );
        if self.config.execution_targets.local_enabled
            && registry.get(crate::host_tools::BROWSER_USE).is_some()
        {
            local_target.metadata["browser_pairing"] = json!(true);
        }
        let public_reader = registry.get("read").is_some_and(|tool| {
            tool.execution_routing_for_arguments(r#"{"url":"https://example.com/"}"#)
                .is_ok_and(|routing| routing == crate::tool::ToolExecutionRouting::PublicWebRead)
        });
        if public_reader {
            local_target
                .capabilities
                .push(crate::tool::web_read::CAPABILITY.into());
            local_target
                .capabilities
                .push(crate::tool::resource_read::HOST_CAPABILITY.into());
        }
        if registered_search {
            local_target
                .capabilities
                .push(crate::tool::resource_search::HOST_CAPABILITY.into());
        }
        local_target.capabilities.sort();
        if !self.config.execution_targets.local_enabled {
            // Keep one durable disabled descriptor so a deployment changing
            // roles cannot accidentally retain a previously-online local
            // Target row. It is not an executable fallback and C-end clients
            // can distinguish it from user-owned Edge Targets.
            // Offline is deliberate here: Disabled is an administrative CAS
            // state which provider registration must never undo. A service
            // switching back from cloud to self-hosted mode must be able to
            // restore its local target on the next clean startup.
            local_target.status = crate::memory::ExecutionTargetStatus::Offline;
            local_target.capabilities.clear();
            local_target.metadata["availability"] = json!("disabled_by_configuration");
            let transfer_enabled = self
                .config
                .execution_targets
                .local_artifact_transfer_enabled
                && registry
                    .physical_tool_names()
                    .iter()
                    .any(|name| name == crate::artifact::ARTIFACT_TRANSFER_TOOL_NAME);
            let mut runtime_host_tools = registry.runtime_host_tool_names();
            if public_reader {
                runtime_host_tools.push(crate::tool::web_read::CAPABILITY.into());
                runtime_host_tools.push(crate::tool::resource_read::HOST_CAPABILITY.into());
            }
            if registered_search {
                runtime_host_tools.push(crate::tool::resource_search::HOST_CAPABILITY.into());
            }
            runtime_host_tools.sort();
            if transfer_enabled || !runtime_host_tools.is_empty() {
                // Transfer and host services (public URL read and Host tools)
                // remain available without publishing workspace capabilities.
                local_target.status = crate::memory::ExecutionTargetStatus::Online;
                let mut capabilities = Vec::new();
                if transfer_enabled {
                    capabilities.push(crate::artifact::ARTIFACT_TRANSFER_TOOL_NAME.into());
                }
                capabilities.extend(runtime_host_tools.iter().cloned());
                local_target.capabilities = capabilities;
                match (transfer_enabled, !runtime_host_tools.is_empty()) {
                    (true, true) => {
                        local_target.name =
                            "Runtime Host services and Artifact transfer endpoint".into();
                        local_target.metadata["availability"] =
                            json!("runtime_host_and_artifact_transfer");
                    }
                    (true, false) => {
                        local_target.name = "Runtime Artifact transfer endpoint".into();
                        local_target.metadata["availability"] = json!("artifact_transfer_only");
                    }
                    (false, true) => {
                        local_target.name = "Runtime Host services endpoint".into();
                        local_target.metadata["availability"] = json!("runtime_host_only");
                    }
                    (false, false) => unreachable!(),
                }
            }
        }
        let personal_owner = self
            .config
            .personal_workspace_namespace
            .as_deref()
            .map(crate::config::personal_workspace_owner_principal_id);
        if let Some(owner) = personal_owner.as_deref() {
            if self.config.server.identity.mode != crate::config::ServerIdentityMode::TrustedGateway
                || self.config.server.identity.provider_id != "morphz-host"
            {
                return Err("Personal target requires the trusted Desktop gateway".into());
            }
            if self.config.execution_targets.local_enabled
                || store
                    .get_execution_target(&local_target.id)
                    .await?
                    .is_some_and(|t| t.owner_principal_id.as_deref() == Some(owner))
            {
                local_target.owner_principal_id = Some(owner.to_owned());
            }
        }
        match (native_bootstrap, personal_owner.as_deref()) {
            (Some(NativeBootstrap::Sqlite(native)), Some(owner)) => {
                native
                    .register_target_descriptor(local_target, Some(owner))
                    .await?;
            }
            (Some(NativeBootstrap::Postgres(native)), Some(owner)) => {
                native
                    .register_target_descriptor(local_target, Some(owner))
                    .await?;
            }
            _ => {
                store.register_execution_target(local_target).await?;
            }
        }
        let mut runtime_managed_ssh_target_ids = HashSet::new();
        for target_config in &self.config.managed_ssh.targets {
            if !runtime_managed_ssh_target_ids.insert(target_config.id.trim().to_string()) {
                return Err(format!(
                    "duplicate Runtime Managed SSH Target id '{}'",
                    target_config.id
                )
                .into());
            }
            let endpoint =
                crate::execution_target::ManagedSshEndpoint::load(&target_config.endpoint_ref)?;
            for (label, alias) in [
                ("private key", endpoint.private_key_secret.as_deref()),
                (
                    "private key passphrase",
                    endpoint.private_key_passphrase_secret.as_deref(),
                ),
                ("password", endpoint.password_secret.as_deref()),
            ] {
                if let Some(alias) = alias {
                    if !secret_store.contains_alias(alias)? {
                        return Err(format!(
                            "{label} Secret '{}' bound to Runtime Managed SSH Target '{}' does not exist",
                            alias, target_config.id
                        )
                        .into());
                    }
                }
            }
            if endpoint.destination.is_none() {
                permissions
                    .profile()
                    .canonical_permission_root(&endpoint.known_hosts_file.to_string_lossy())
                    .map_err(|error| {
                        format!(
                            "known_hosts_file for Runtime Managed SSH Target '{}' cannot be authorized: {error}",
                            target_config.id
                        )
                    })?;
            }
            runtime_managed_ssh_provisioner
                .register_configured_target(target_config, endpoint)
                .await?;
        }
        for durable_target in store
            .list_execution_targets(ExecutionTargetFilter {
                provider_node_is_null: true,
                kind: Some(crate::memory::ExecutionTargetKind::ManagedSsh),
                ..Default::default()
            })
            .await?
            .into_iter()
            .filter(|target| {
                target.kind == crate::memory::ExecutionTargetKind::ManagedSsh
                    && target.provider_node_id.is_none()
                    && target
                        .metadata
                        .get("execution_location")
                        .and_then(Value::as_str)
                        == Some("runtime")
                    && !runtime_managed_ssh_target_ids.contains(&target.id)
                    && target.status != ExecutionTargetStatus::Disabled
            })
        {
            if !runtime_managed_ssh_provisioner.belongs_to_current_runtime_host(&durable_target) {
                tracing::debug!(
                    target_id = %durable_target.id,
                    owner_runtime_host_id = ?durable_target.metadata.get("runtime_host_id"),
                    event_code = "runtime.managed_ssh.foreign_host_route_skipped",
                    "Skipped a system OpenSSH Target owned by another Runtime host"
                );
                continue;
            }
            match runtime_managed_ssh_provisioner
                .restore_route(&durable_target)
                .await
            {
                Ok(()) => {
                    tracing::debug!(
                        target_id = %durable_target.id,
                        host = ?durable_target.metadata.get("host"),
                        event_code = "runtime.managed_ssh.route_restored",
                        "Restored the process-local Managed SSH route descriptor without dialing the remote host"
                    );
                }
                Err(error) => {
                    tracing::warn!(
                        target_id = %durable_target.id,
                        error = %error,
                        event_code = "runtime.managed_ssh.route_restore_deferred",
                        "Runtime Managed SSH route descriptor was not restored; it can be retried with resolve_target(target_id)"
                    );
                }
            }
        }
        let durable_approval_services = DurableApprovalServices::new(
            Arc::clone(&permissions),
            Arc::clone(&store) as Arc<dyn ApprovalStore>,
            Arc::clone(&store) as Arc<dyn ExecutionApprovalStore>,
            Arc::clone(&store) as Arc<dyn crate::memory::CapabilityLeaseStore>,
            human_approval_hub.clone(),
            durable_human_decisions,
            self.config.edge_execution.capability_leases_enabled,
            self.config.edge_execution.capability_lease_ttl.as_secs(),
        );
        let edge_approval_coordinator =
            Arc::new(crate::execution_target::EdgeApprovalCoordinator::new(
                durable_approval_services.clone(),
                Arc::clone(&store) as Arc<dyn RuntimeStore>,
                Arc::clone(&bus),
                self.config
                    .edge_execution
                    .default_command_lease
                    .as_secs()
                    .max(60),
            ));
        let message_attachment_root = PathBuf::from(&self.config.background_task.artifact_dir);
        let message_attachment_root = if message_attachment_root.is_absolute() {
            message_attachment_root
        } else {
            std::env::current_dir()?.join(message_attachment_root)
        };
        let execution_targets = Arc::new(
            crate::execution_target::ExecutionTargetDispatcher::new(
                Arc::clone(&store) as Arc<dyn ExecutionTargetStore>,
                Arc::clone(&store) as Arc<dyn crate::memory::ExecutionTargetAuthorizationStore>,
            )
            .with_write_root_authority(
                Arc::clone(&store) as Arc<dyn crate::memory::CapabilityLeaseStore>,
                Arc::clone(&permissions),
            )
            .with_message_attachment_store(
                Arc::clone(&store) as Arc<dyn EventStore>,
                message_attachment_root.clone(),
                self.config.model_input.max_artifact_bytes,
            )
            .with_attachment_session_authority(
                Arc::clone(&store) as Arc<dyn crate::memory::SessionStore>
            )
            .with_read_decoders(read_decoders),
        );
        execution_targets
            .register_backend(Arc::new(crate::execution_target::InProcessLocalBackend));
        let edge_backend = Arc::new(
            crate::execution_target::EdgeNodeBackend::new(
                Arc::clone(&store) as Arc<dyn crate::memory::EdgeExecutionStore>
            )
            .with_approval_coordinator(Arc::clone(&edge_approval_coordinator)),
        );
        execution_targets
            .register_backend(Arc::clone(&edge_backend)
                as Arc<dyn crate::execution_target::ExecutionTargetBackend>);
        execution_targets.register_artifact_transfer_backend(edge_backend);
        execution_targets.register_artifact_transfer_backend(Arc::new(
            crate::execution_target::EdgeProxyArtifactTransferBackend::new(
                Arc::clone(&store) as Arc<dyn crate::memory::EdgeExecutionStore>
            )
            .with_approval_coordinator(Arc::clone(&edge_approval_coordinator)),
        ));
        let artifact_transfer_stages = crate::artifact::ArtifactTransferStageStore::new(
            self.config.background_task.artifact_dir.clone(),
        );
        let message_attachment_stages = crate::model_input::MessageAttachmentStageStore::new(
            &self.config.background_task.artifact_dir,
            std::time::Duration::from_secs(self.config.model_input.attachment_stage_ttl.as_secs()),
        )?
        .with_index(Arc::clone(&store) as Arc<dyn crate::memory::AttachmentStageIndexStore>);
        message_attachment_stages.initialize_index().await?;
        let managed_ssh_backend = Arc::new(crate::execution_target::ManagedSshBackend::new(
            Arc::clone(&store) as Arc<dyn crate::memory::EdgeExecutionStore>,
            Arc::clone(&runtime_managed_ssh_endpoints),
            artifact_transfer_stages.clone(),
            Arc::clone(&permissions),
            Arc::clone(&secret_store),
        ));
        execution_targets.register_backend(Arc::clone(&managed_ssh_backend)
            as Arc<dyn crate::execution_target::ExecutionTargetBackend>);
        execution_targets.register_artifact_transfer_backend(managed_ssh_backend);
        execution_targets.register_artifact_transfer_backend(Arc::new(
            crate::execution_target::RuntimeEdgeArtifactTransferBackend::new(
                Arc::clone(&store) as Arc<dyn crate::memory::EdgeExecutionStore>,
                Arc::clone(&store) as Arc<dyn crate::memory::ExecutionJobStore>,
                artifact_transfer_stages.clone(),
                Arc::clone(&permissions),
            )
            .with_approval_coordinator(Arc::clone(&edge_approval_coordinator))
            .with_message_attachment_store(
                Arc::clone(&store) as Arc<dyn EventStore>,
                message_attachment_root.clone(),
            ),
        ));
        execution_targets.register_artifact_transfer_backend(Arc::new(
            crate::execution_target::EdgeRelayArtifactTransferBackend::new(
                Arc::clone(&store) as Arc<dyn crate::memory::EdgeExecutionStore>,
                Arc::clone(&store) as Arc<dyn crate::memory::ExecutionJobStore>,
                artifact_transfer_stages.clone(),
            )
            .with_approval_coordinator(Arc::clone(&edge_approval_coordinator)),
        ));
        for backend in self.execution_target_backends {
            execution_targets.register_backend(backend);
        }
        let runtime_client = Arc::clone(&self.client);
        let orchestrator = Orchestrator::assemble_with_scheduler_kernel(
            Arc::clone(&bus),
            Arc::clone(&store) as Arc<dyn EventStore>,
            Some(Arc::clone(&store) as Arc<dyn RuntimeStore>),
            Some(Arc::clone(&scheduler_kernel)),
            self.client,
            Arc::clone(&registry),
            self.config.orchestrator.clone(),
            self.config.model_input.clone(),
            Arc::clone(&context_engine),
            objective_evaluations,
            Some(Arc::clone(&objective_supervisor)),
            Arc::clone(&timer_engine),
            Some(Arc::clone(&thread_scheduler)),
            Some(Arc::clone(&execution_jobs)),
            Some(Arc::clone(&execution_targets)),
            Some(Arc::clone(&store) as Arc<dyn crate::memory::ActionGroupStore>),
            Some(Arc::clone(&background_scheduler)),
            Some(durable_approval_services),
            Some(Arc::clone(&harness_registry)),
            message_attachment_root,
        )?;
        let _ = orchestrator
            .economics
            .set(Arc::new(crate::context_economics::Monitor::new(
                self.config.usage_pricing.clone(),
            )));
        thread_control.bind(&orchestrator);
        let runtime = MorphzRuntime {
            inner: Arc::new(RuntimeInner {
                versions,
                default_response_annotations: std::sync::Mutex::new(
                    self.config.orchestrator.response_annotations,
                ),
                config: self.config,
                provider_catalog_config: RwLock::new(provider_catalog_config),
                identity: self.identity,
                identity_provider,
                permissions,
                sqlite_database_path,
                storage_label,
                observability,
                client: runtime_client,
                reviewer_client: RwLock::new(separate_reviewer_client),
                auto_review_provider: built_in_auto_review_provider,
                bus,
                store,
                registry,
                harness_registry,
                session_io: self.session_io,
                model_context_capacity,
                model_context_capacities,
                model_prompt_token_limit_overrides,
                context_engine,
                orchestrator,
                objective_supervisor,
                thread_scheduler,
                scheduler_kernel,
                execution_jobs,
                execution_targets,
                artifact_transfer_stages,
                message_attachment_stages,
                background_scheduler,
                computer,
                terminals,
                secret_store,
                provider_auth_manager,
                timer_engine,
                human_approval_hub,
                #[cfg(feature = "experimental-cognitive-coordination")]
                cognitive_coordination_network,
                runtime_instance_id: new_runtime_instance_id(),
                process_started_at: chrono::Utc::now(),
                recovery: std::sync::RwLock::new(RuntimeRecoveryStatus::default()),
                started: AtomicBool::new(false),
                start_lock: tokio::sync::Mutex::new(()),
            }),
        };
        runtime.inner.bus.bind_dispatch_owner(&runtime.inner);
        runtime.inner.terminals.bind_change_bus(&runtime.inner.bus);
        let weak = Arc::downgrade(&runtime.inner);
        runtime.inner.terminals.bind_source(Arc::new(move |caller| {
            let weak = weak.clone();
            Box::pin(async move {
                let runtime = MorphzRuntime {
                    inner: weak
                        .upgrade()
                        .ok_or("Runtime terminal owner is unavailable")?,
                };
                let thread = runtime
                    .inner
                    .store
                    .get_thread(&caller.thread_id)
                    .await?
                    .ok_or("terminal source Thread does not exist")?;
                if thread.session_id != caller.session_id
                    || thread.context_id != caller.context_id
                    || thread.initiating_principal_id != caller.initiating_principal_id
                {
                    return Err("terminal source Thread identity mismatch".into());
                }
                let source = runtime
                    .thread_origins(&caller.context_id, std::slice::from_ref(&thread))
                    .await?
                    .remove(&thread.id)
                    .ok_or("terminal original input cannot be verified")?;
                Ok(match source {
                    ThreadOrigin::Input { source, .. } => source.root_turn_id,
                    ThreadOrigin::Schedule { source_turn_id, .. } => source_turn_id,
                })
            })
        }));
        Ok(runtime)
    }
}

/// Apply the same decision to registration, execution (including aliases),
/// advertised node capabilities and the model's stable tool definitions.
struct ApplicationTools<'a> {
    registry: &'a Registry,
    selection: &'a crate::config::ToolConfig,
    available: std::collections::BTreeSet<String>,
}

impl ApplicationTools<'_> {
    fn register(&mut self, tool: Arc<dyn Tool>) {
        self.available.insert(tool.name().to_owned());
        if self.selection.allows(tool.name()) {
            self.registry.register(tool);
        }
    }
}

struct DefaultToolDependencies<'a, 'b> {
    catalog: &'a mut ApplicationTools<'b>,
    pub(in crate::runtime) context_engine: &'a Arc<ContextEngine>,
    pub(in crate::runtime) objective_supervisor: &'a Arc<ObjectiveSupervisor>,
    pub(in crate::runtime) objective_evaluations: &'a Arc<ObjectiveEvaluationRegistry>,
    pub(in crate::runtime) harness_registry: &'a Arc<DomainHarnessRegistry>,
    pub(in crate::runtime) event_store: &'a Arc<dyn EventStore>,
    pub(in crate::runtime) capability_binding_store: Arc<dyn crate::memory::ContextCapabilityBindingStore>,
    pub(in crate::runtime) thread_store: Arc<dyn crate::memory::ThreadStore>,
    pub(in crate::runtime) target_store: Arc<dyn ExecutionTargetStore>,
    pub(in crate::runtime) target_authorizations: Arc<dyn crate::memory::ExecutionTargetAuthorizationStore>,
    pub(in crate::runtime) permissions: &'a Arc<PermissionBroker>,
    pub(in crate::runtime) read_sources:crate::tool::resource_read::Sources,
    pub(in crate::runtime) search_sources: crate::tool::resource_search::Sources,
    pub(in crate::runtime) read_decoders: crate::tool::resource_read::Decoders,
    pub(in crate::runtime) bus: &'a Arc<InMemoryEventBus>,
    pub(in crate::runtime) thread_scheduler: &'a Arc<ThreadScheduler>,
    pub(in crate::runtime) scheduler_kernel: &'a Arc<SchedulerKernel>,
    pub(in crate::runtime) background_scheduler: &'a Arc<BackgroundTaskScheduler>,
    pub(in crate::runtime) secret_store: &'a Arc<SecretStore>,
    pub(in crate::runtime) config: &'a AppConfig,
    pub(in crate::runtime) policy: RuntimeToolPolicy,
    #[cfg(feature = "experimental-cognitive-coordination")]
    pub(in crate::runtime) cognitive_coordination_network: Option<
        Arc<
            crate::experimental::cognitive_coordination_network::CognitiveCoordinationNetworkService,
        >,
    >,
}

fn register_default_tools(
    dependencies: DefaultToolDependencies<'_, '_>,
) -> Result<(), RuntimeError> {
    let DefaultToolDependencies {
        catalog,
        context_engine,
        objective_supervisor,
        objective_evaluations,
        harness_registry,
        event_store,
        capability_binding_store,
        thread_store,
        target_store,
        target_authorizations,
        permissions,
        read_sources,
        search_sources,
        read_decoders,
        bus,
        thread_scheduler,
        scheduler_kernel,
        background_scheduler,
        secret_store,
        config,
        policy,
        #[cfg(feature = "experimental-cognitive-coordination")]
        cognitive_coordination_network,
    } = dependencies;
    if config.orchestrator.context_transactions_enabled {
        catalog.register(Arc::new(ContextTxTool::new(Arc::clone(context_engine))));
    }
    catalog.register(Arc::new(crate::steering::SteerTool {
        context: Arc::clone(context_engine),
        bus: Arc::clone(bus),
    }));
    #[cfg(not(feature = "experimental-cognitive-coordination"))]
    let _ = capability_binding_store;
    #[cfg(feature = "experimental-cognitive-coordination")]
    if let Ok(permit) = crate::experimental::require_enabled(
        &config.experimental.enabled,
        crate::experimental::COGNITIVE_COORDINATION,
    ) {
        let backend: Arc<
            dyn crate::experimental::cognitive_coordination_sdk::CognitiveCoordinationBackend,
        > = match cognitive_coordination_network {
            Some(service) => Arc::new(service),
            None => Arc::new(
                crate::experimental::cognitive_coordination_sdk::UnavailableCognitiveCoordinationBackend,
            ),
        };
        catalog.register(Arc::new(
            crate::experimental::cognitive_coordination_sdk::CoordinateTool::new(
                permit,
                capability_binding_store,
                backend,
            ),
        ));
    }
    catalog.register(Arc::new(HarnessListTool::new(Arc::clone(harness_registry))));
    catalog.register(Arc::new(HarnessSelectTool::new(
        Arc::clone(harness_registry),
        Arc::clone(event_store),
        Arc::clone(objective_evaluations),
    )));
    catalog.register(Arc::new(ObjectiveCreateTool::new(
        Arc::clone(objective_supervisor),
        Arc::clone(context_engine),
        Arc::clone(harness_registry),
    )));
    catalog.register(Arc::new(ObjectiveUpdateTool::new(
        Arc::clone(objective_supervisor),
        Arc::clone(context_engine),
    )));
    catalog.register(Arc::new(ObjectiveAmendTool::new(
        Arc::clone(objective_supervisor),
        Arc::clone(context_engine),
    )));
    catalog.register(Arc::new(SendMessageTool::new(
        Arc::clone(bus),
        context_engine
            .session_store()
            .expect("Runtime ContextEngine requires a SessionStore"),
    )));
    catalog.register(Arc::new(SessionSignalTool::new(
        Arc::clone(bus),
        Arc::clone(event_store),
        context_engine
            .session_store()
            .expect("Runtime ContextEngine requires a SessionStore"),
    )));
    catalog.register(Arc::new(
        ScheduleTxTool::new(
            Arc::clone(thread_scheduler),
            context_engine
                .session_store()
                .expect("Runtime ContextEngine requires a SessionStore"),
        )
        .with_objective_store(objective_supervisor.store())
        .with_scheduler_kernel(Arc::clone(scheduler_kernel))
        .with_allowed_evaluation_models(
            std::iter::once(config.llm.model.clone())
                .chain(config.llm.allowed_evaluation_models.iter().cloned()),
        )
        .with_evaluation_model_policy(Arc::clone(context_engine)),
    ));
    catalog.register(Arc::new(PrincipalTool::new(
        context_engine
            .session_store()
            .expect("Runtime ContextEngine requires a SessionStore"),
    )));
    catalog.register(Arc::new(
        ListSecretsTool::new(Arc::clone(secret_store)).with_target_scope(
            context_engine
                .session_store()
                .expect("Runtime ContextEngine requires a SessionStore"),
            Arc::clone(&thread_store),
            Arc::clone(&target_store),
            Arc::clone(&target_authorizations),
        ),
    ));
    if policy.context_only {
        return Ok(());
    }
    catalog.register(Arc::new(
        RequestSecretTool::new(Arc::clone(secret_store)).with_target_scope(
            context_engine
                .session_store()
                .expect("Runtime ContextEngine requires a SessionStore"),
            thread_store,
            target_store,
            target_authorizations,
        ),
    ));
    catalog.register(Arc::new(WriteFileTool::new_with_runtime(
        Arc::clone(permissions),
        Arc::clone(bus),
    )));
    catalog.register(Arc::new(
        ReadFileTool::new_with_permissions_and_limit(
            Arc::clone(permissions),
            config.model_input.max_artifact_bytes,
        )
        .with_sources(read_sources)
        .with_decoders(read_decoders),
    ));
    catalog.register(Arc::new(crate::browser_edge::RunBrowserProgram::new(
        Arc::clone(permissions),
    )));
    catalog.register(Arc::new(crate::browser_use::BrowserTool(Arc::clone(
        permissions,
    ))));
    catalog.register(Arc::new(crate::mobile_sandbox::MobileComputeTool::new(
        Arc::clone(permissions),
        config.model_input.max_artifact_bytes,
    )));
    catalog.register(Arc::new(crate::mobile_sandbox::MobileCaptureTool::new(
        Arc::clone(permissions),
        config.model_input.max_artifact_bytes,
    )));
    catalog.register(Arc::new(crate::mobile_sandbox::MobileSensorsTool::new(
        Arc::clone(permissions),
    )));
    catalog.register(Arc::new(crate::mobile_sandbox::MobileSystemTool::new(
        Arc::clone(permissions),
    )));
    catalog.register(Arc::new(EditFileTool::new_with_runtime(
        Arc::clone(permissions),
        Arc::clone(bus),
    )));
    catalog.register(Arc::new(GitStatusTool::new_with_permissions(Arc::clone(
        permissions,
    ))));
    catalog.register(Arc::new(GitDiffTool::new_with_permissions(Arc::clone(
        permissions,
    ))));
    catalog.register(Arc::new(GitLogTool::new_with_permissions(Arc::clone(
        permissions,
    ))));
    catalog.register(Arc::new(DiagnosticsTool::new_with_permissions(Arc::clone(
        permissions,
    ))));
    catalog.register(Arc::new(DevServerTool::new_with_permissions(Arc::clone(
        permissions,
    ))));
    catalog.register(Arc::new(
        SearchTool::new_with_permissions(Arc::clone(permissions)).with_sources(search_sources),
    ));
    catalog.register(Arc::new(crate::artifact::TransferTool::new(Arc::clone(
        permissions,
    ))));
    catalog.register(Arc::new(RecallTool::new(Arc::clone(context_engine))));
    catalog.register(Arc::new(
        ExecuteCommandTool::new_with_permissions_scheduler_and_secret_store(
            Arc::clone(bus),
            Arc::new(config.background_task.clone()),
            Arc::clone(permissions),
            config.orchestrator.tool_timeout_secs,
            Some(Arc::clone(background_scheduler)),
            Arc::clone(secret_store),
        ),
    ));
    catalog.register(Arc::new(ListTasksTool::new(Arc::clone(
        background_scheduler,
    ))));
    catalog.register(Arc::new(TaskStatusTool::new(Arc::clone(
        background_scheduler,
    ))));
    let task_check: Arc<dyn crate::tool::Tool> = Arc::new(CheckTaskAfterTool::new(
        Arc::clone(background_scheduler),
        config.background_task.timeout_notify_secs,
    ));
    catalog.register(Arc::clone(&task_check));
    if config.tools.allows(task_check.name()) {
        catalog.registry.register_alias("wait_task", task_check);
    }
    catalog.register(Arc::new(KillTaskTool::new(Arc::clone(
        background_scheduler,
    ))));
    if !policy.coding_eval {
        if let Some(versions) = context_engine.versions.as_ref() {
            catalog.register(Arc::new(
                crate::orchestrator::context::cognitive_version::SnapshotTool(versions.clone()),
            ));
        }
    }
    catalog.register(Arc::new(
        DelegateTool::new(Arc::clone(bus))
            .with_snapshot_forks(!policy.coding_eval && config.tools.allows("context_snapshot"))
            .with_evaluation_model_policy(Arc::clone(context_engine)),
    ));
    let mut skills = ListSkillsTool::new_with_permissions(Arc::clone(permissions));
    if policy.coding_eval || config.tools.task_skills_dir.is_some() {
        skills = skills.workspace_only(config.tools.task_skills_dir.as_deref())?;
    }
    catalog.register(Arc::new(skills));
    Ok(())
}
