use super::{ExecutionJobRecord, MorphzRuntime, RuntimeError, SchedulerThreadSnapshot};
use crate::memory::{ExecutionTargetKind, ExecutionTargetRecord};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ExecutionTargetSummary {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<ExecutionTargetKind>,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_root: Option<String>,
}

fn is_hex_container_id(value: &str) -> bool {
    let trimmed = value.trim();
    (12..=64).contains(&trimmed.len()) && trimmed.bytes().all(|b| b.is_ascii_hexdigit())
}

pub(crate) fn is_cloud_sandbox_descriptor(
    kind: Option<ExecutionTargetKind>,
    name: &str,
    workspace_root: Option<&str>,
) -> bool {
    let trimmed = name.trim();
    kind == Some(ExecutionTargetKind::ManagedCloudWorker)
        || trimmed == "Cloud Sandbox"
        || (workspace_root == Some("/workspace")
            && (trimmed == "Edge Workspace" || is_hex_container_id(trimmed)))
}

fn non_empty_trimmed(value: Option<&str>) -> Option<&str> {
    value.map(str::trim).filter(|v| !v.is_empty())
}

fn ssh_endpoint_fallback(target: &ExecutionTargetRecord) -> Option<&str> {
    non_empty_trimmed(
        target
            .metadata
            .get("endpoint_ref")
            .and_then(|value| value.as_str()),
    )
    .or_else(|| non_empty_trimmed(target.metadata.get("host").and_then(|value| value.as_str())))
}

/// Resolves the authoritative historical execution target ID for a Thread
/// without consulting today's mutable session default.
///
/// Precedence:
/// 1. Non-local latest ExecutionJob `target_id` (real remote/Edge/SSH target,
///    also covers legacy Threads without `thread.target_id`).
/// 2. Persisted `thread.target_id` when present (so trailing `morphz_platform`
///    `"local"` host jobs do not overwrite an Edge/SSH/Cloud Sandbox thread, and
///    local Desktop physical threads keep `"local"`).
/// 3. `None` when neither is bound (pure conversation / platform-only threads).
pub(crate) fn thread_effective_target_id(
    thread_target_id: Option<&str>,
    latest_job_target_id: Option<&str>,
) -> Option<String> {
    if let Some(job_target) = non_empty_trimmed(latest_job_target_id) {
        if job_target != "local" {
            return Some(job_target.to_owned());
        }
    }
    non_empty_trimmed(thread_target_id).map(str::to_owned)
}

impl MorphzRuntime {
    pub(super) async fn resolve_execution_target_summaries(
        &self,
        target_ids: &[String],
    ) -> Result<HashMap<String, ExecutionTargetSummary>, RuntimeError> {
        let mut unique = Vec::new();
        let mut seen = HashSet::new();
        for id in target_ids {
            let trimmed = id.trim();
            if trimmed.is_empty() {
                continue;
            }
            if seen.insert(trimmed.to_owned()) {
                unique.push(trimmed.to_owned());
            }
        }
        let mut summaries = HashMap::with_capacity(unique.len());
        for target_id in unique {
            if let Some(target) = self.inner.store.get_execution_target(&target_id).await? {
                let mut name = target.name.trim().to_owned();
                let workspace_root = non_empty_trimmed(target.workspace_root.as_deref())
                    .map(str::to_owned);
                if is_cloud_sandbox_descriptor(
                    Some(target.kind),
                    &name,
                    workspace_root.as_deref(),
                ) {
                    name = "Cloud Sandbox".to_owned();
                } else {
                    match target.kind {
                        ExecutionTargetKind::EdgeNode => {
                            let needs_node_name = name.is_empty()
                                || name == "Edge Workspace"
                                || is_hex_container_id(&name);
                            if needs_node_name {
                                if let (Some(node_id), Some(owner_id)) = (
                                    non_empty_trimmed(target.provider_node_id.as_deref()),
                                    non_empty_trimmed(target.owner_principal_id.as_deref()),
                                ) {
                                    if let Some(node) = self
                                        .inner
                                        .store
                                        .get_owned_execution_node(node_id, owner_id)
                                        .await?
                                    {
                                        if let Some(node_name) =
                                            non_empty_trimmed(Some(node.name.as_str()))
                                        {
                                            name = node_name.to_owned();
                                        }
                                    }
                                }
                            }
                            if name.is_empty() {
                                name = target.id.clone();
                            }
                        }
                        ExecutionTargetKind::ManagedSsh => {
                            if name.is_empty() {
                                name = ssh_endpoint_fallback(&target)
                                    .unwrap_or(target.id.as_str())
                                    .to_owned();
                            }
                        }
                        ExecutionTargetKind::InProcessLocal => {
                            if name.is_empty() {
                                name = "local".to_owned();
                            }
                        }
                        ExecutionTargetKind::ManagedCloudWorker => {
                            name = "Cloud Sandbox".to_owned();
                        }
                    }
                }
                summaries.insert(
                    target_id.clone(),
                    ExecutionTargetSummary {
                        id: target.id,
                        kind: Some(target.kind),
                        name,
                        workspace_root,
                    },
                );
            } else if target_id == "local" {
                summaries.insert(
                    target_id.clone(),
                    ExecutionTargetSummary {
                        id: target_id,
                        kind: Some(ExecutionTargetKind::InProcessLocal),
                        name: "local".to_owned(),
                        workspace_root: None,
                    },
                );
            } else {
                summaries.insert(
                    target_id.clone(),
                    ExecutionTargetSummary {
                        id: target_id.clone(),
                        kind: None,
                        name: target_id,
                        workspace_root: None,
                    },
                );
            }
        }
        Ok(summaries)
    }

    pub(super) async fn attach_execution_targets(
        &self,
        snapshots: &mut [SchedulerThreadSnapshot],
        latest_job_targets: &HashMap<String, Option<String>>,
    ) -> Result<(), RuntimeError> {
        let mut target_ids = Vec::with_capacity(snapshots.len());
        let mut effective = Vec::with_capacity(snapshots.len());
        for snapshot in snapshots.iter() {
            let latest_job = latest_job_targets
                .get(&snapshot.thread.id)
                .and_then(|value| value.as_deref());
            let id = thread_effective_target_id(snapshot.thread.target_id.as_deref(), latest_job);
            if let Some(ref target_id) = id {
                target_ids.push(target_id.clone());
            }
            effective.push(id);
        }
        let summaries = self.resolve_execution_target_summaries(&target_ids).await?;
        for (snapshot, target_id) in snapshots.iter_mut().zip(effective) {
            snapshot.execution_target = target_id
                .as_deref()
                .and_then(|id| summaries.get(id).cloned());
        }
        Ok(())
    }

    pub(super) async fn attach_execution_record_targets(
        &self,
        snapshots: &mut [SchedulerThreadSnapshot],
        latest_job_targets: &HashMap<String, Option<String>>,
        job_headers: &mut [crate::memory::job_header::JobHeader],
        jobs: &[ExecutionJobRecord],
    ) -> Result<HashMap<String, ExecutionTargetSummary>, RuntimeError> {
        let mut target_ids =
            Vec::with_capacity(snapshots.len() + job_headers.len() + jobs.len());
        let mut effective_threads = Vec::with_capacity(snapshots.len());
        for snapshot in snapshots.iter() {
            let latest_job = latest_job_targets
                .get(&snapshot.thread.id)
                .and_then(|value| value.as_deref());
            let id = thread_effective_target_id(snapshot.thread.target_id.as_deref(), latest_job);
            if let Some(ref target_id) = id {
                target_ids.push(target_id.clone());
            }
            effective_threads.push(id);
        }
        for header in job_headers.iter() {
            if !header.target_id.trim().is_empty() {
                target_ids.push(header.target_id.clone());
            }
        }
        for job in jobs {
            if !job.target_id.trim().is_empty() {
                target_ids.push(job.target_id.clone());
            }
        }
        let summaries = self.resolve_execution_target_summaries(&target_ids).await?;
        for (snapshot, target_id) in snapshots.iter_mut().zip(effective_threads) {
            snapshot.execution_target = target_id
                .as_deref()
                .and_then(|id| summaries.get(id).cloned());
        }
        for header in job_headers.iter_mut() {
            header.execution_target = summaries.get(header.target_id.trim()).cloned();
        }
        Ok(summaries)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::AppConfig;
    use crate::llm::{Client, Message, Response, ToolDefinition};
    use crate::memory::{
        ExecutionRetrySafety, ExecutionTargetRegistration, ExecutionTargetStatus, NewExecutionJob,
        NewNodePairingCode, NewSession, NewThread, NewThreadActivation, PairExecutionNode,
        SessionMountKind, ThreadKind, ThreadSupervision,
    };
    use crate::runtime::{MorphzRuntime, SqliteStore};
    use serde_json::json;
    use sqlx::Row;
    use std::sync::Arc;

    struct DummyClient;

    #[async_trait::async_trait]
    impl Client for DummyClient {
        async fn create_completion(
            &self,
            _messages: Vec<Message>,
            _tools: Vec<ToolDefinition>,
        ) -> Result<Response, RuntimeError> {
            Ok(Response {
                content: "ok".to_string(),
                tool_calls: Vec::new(),
            })
        }
    }

    async fn build_test_runtime(db_path: &std::path::Path) -> MorphzRuntime {
        let mut config = AppConfig::default();
        config.background_task.artifact_dir = db_path
            .parent()
            .unwrap()
            .join("stages")
            .to_string_lossy()
            .into_owned();
        let runtime = MorphzRuntime::builder(config, Arc::new(DummyClient))
            .database_path(db_path.to_string_lossy())
            .build()
            .await
            .unwrap();
        runtime.start().await.unwrap();
        runtime
    }

    #[test]
    fn thread_effective_target_id_preserves_remote_node_and_ignores_bare_null_threads() {
        assert_eq!(
            thread_effective_target_id(Some("node-mac-a"), Some("local")).as_deref(),
            Some("node-mac-a")
        );
        assert_eq!(
            thread_effective_target_id(Some("local"), Some("node-mac-b")).as_deref(),
            Some("node-mac-b")
        );
        assert_eq!(
            thread_effective_target_id(None, Some("node-ssh-vultr")).as_deref(),
            Some("node-ssh-vultr")
        );
        assert_eq!(
            thread_effective_target_id(Some("local"), Some("local")).as_deref(),
            Some("local")
        );
        assert_eq!(
            thread_effective_target_id(Some("local"), None).as_deref(),
            Some("local")
        );
        assert_eq!(thread_effective_target_id(None, Some("local")), None);
        assert_eq!(thread_effective_target_id(None, None), None);
    }

    #[tokio::test]
    async fn sqlite_thread_activity_flags_subquery_uses_indexed_seek_without_temp_sort() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("plan.db");
        let store = SqliteStore::new(&db.to_string_lossy()).await.unwrap();
        drop(store);
        let pool = sqlx::SqlitePool::connect(&format!("sqlite://{}", db.display()))
            .await
            .unwrap();
        let rows = sqlx::query(
            r#"EXPLAIN QUERY PLAN
            SELECT t.id,
            (SELECT j.target_id FROM execution_jobs j
             WHERE j.context_id = t.context_id AND j.thread_id = t.id
             ORDER BY j.created_at DESC, j.id DESC LIMIT 1) AS latest_job_target_id
            FROM threads t
            WHERE t.context_id = 'ctx-1' AND t.id IN ('thread-1', 'thread-2')"#,
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        let details = rows
            .iter()
            .map(|row| row.get::<String, _>("detail"))
            .collect::<Vec<_>>();
        assert!(
            details
                .iter()
                .any(|detail| detail.contains("idx_inspection_job_thread")),
            "expected idx_inspection_job_thread in query plan: {details:?}"
        );
        assert!(
            details.iter().all(|detail| !detail.contains("USE TEMP B-TREE")),
            "unexpected temp B-tree sort in query plan: {details:?}"
        );
        assert!(
            details
                .iter()
                .all(|detail| !detail.contains("SCAN execution_jobs") && !detail.contains("SCAN j")),
            "unexpected execution_jobs table scan in query plan: {details:?}"
        );
    }

    #[tokio::test]
    async fn target_summaries_normalize_cloud_edge_ssh_local_and_deleted_targets() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("targets.db");
        let runtime = build_test_runtime(&db).await;
        let store = &runtime.inner.store;
        let principal_id = runtime.identity().principal_id.clone();

        store
            .create_node_pairing_code(NewNodePairingCode {
                code_hash: "hash-node-mac-a".into(),
                owner_principal_id: principal_id.clone(),
                expires_at: chrono::Utc::now() + chrono::Duration::minutes(5),
            })
            .await
            .unwrap();
        let node = store
            .pair_execution_node(PairExecutionNode {
                node_id: "node-mac-a".into(),
                code_hash: "hash-node-mac-a".into(),
                name: "mbp-m4pro.local".into(),
                device_key_fingerprint: "fp-a".into(),
                device_public_key: "pk-a".into(),
                protocol_version: 1,
                platform: Some("macos".into()),
                capabilities: vec!["exec".into()],
                metadata: json!({}),
            })
            .await
            .unwrap();
        assert_eq!(node.name, "mbp-m4pro.local");

        store
            .register_execution_target(ExecutionTargetRegistration {
                id: "target-cloud".into(),
                owner_principal_id: Some(principal_id.clone()),
                provider_node_id: Some("container-123".into()),
                kind: ExecutionTargetKind::EdgeNode,
                name: "0123456789abcdef0123".into(),
                status: ExecutionTargetStatus::Online,
                platform: Some("linux".into()),
                workspace_root: Some("/workspace".into()),
                capabilities: vec!["exec".into()],
                metadata: json!({}),
                policy_digest: "p".into(),
                last_seen_at: None,
            })
            .await
            .unwrap();
        store
            .register_execution_target(ExecutionTargetRegistration {
                id: "target-edge".into(),
                owner_principal_id: Some(principal_id.clone()),
                provider_node_id: Some("node-mac-a".into()),
                kind: ExecutionTargetKind::EdgeNode,
                name: "Edge Workspace".into(),
                status: ExecutionTargetStatus::Offline,
                platform: Some("macos".into()),
                workspace_root: Some("/Users/test".into()),
                capabilities: vec!["exec".into()],
                metadata: json!({}),
                policy_digest: "p".into(),
                last_seen_at: None,
            })
            .await
            .unwrap();
        store
            .register_execution_target(ExecutionTargetRegistration {
                id: "target-ssh".into(),
                owner_principal_id: Some(principal_id),
                provider_node_id: None,
                kind: ExecutionTargetKind::ManagedSsh,
                name: "vultr".into(),
                status: ExecutionTargetStatus::Online,
                platform: Some("linux".into()),
                workspace_root: Some("/srv/app".into()),
                capabilities: vec!["exec".into()],
                metadata: json!({"endpoint_ref": "root@vultr.example"}),
                policy_digest: "p".into(),
                last_seen_at: None,
            })
            .await
            .unwrap();

        let summaries = runtime
            .resolve_execution_target_summaries(&[
                "target-cloud".into(),
                "target-edge".into(),
                "target-ssh".into(),
                "local".into(),
                "deleted-target".into(),
                "target-edge".into(),
            ])
            .await
            .unwrap();
        assert_eq!(summaries["target-cloud"].name, "Cloud Sandbox");
        assert_eq!(summaries["target-edge"].name, "mbp-m4pro.local");
        assert_eq!(
            summaries["target-edge"].kind,
            Some(ExecutionTargetKind::EdgeNode)
        );
        assert_eq!(summaries["target-ssh"].name, "vultr");
        assert_eq!(
            summaries["target-ssh"].kind,
            Some(ExecutionTargetKind::ManagedSsh)
        );
        assert_eq!(summaries["local"].name, "local");
        assert_eq!(
            summaries["local"].kind,
            Some(ExecutionTargetKind::InProcessLocal)
        );
        assert_eq!(summaries["deleted-target"].name, "deleted-target");
        assert_eq!(summaries["deleted-target"].kind, None);
    }

    #[tokio::test]
    async fn thread_activity_flags_picks_latest_job_target_via_index() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("flags.db");
        let runtime = build_test_runtime(&db).await;
        let store = &runtime.inner.store;
        let id = runtime.identity();
        store
            .register_execution_target(ExecutionTargetRegistration {
                id: "edge-node-1".into(),
                owner_principal_id: Some(id.principal_id.clone()),
                provider_node_id: None,
                kind: ExecutionTargetKind::EdgeNode,
                name: "mini-m4.local".into(),
                status: ExecutionTargetStatus::Online,
                platform: Some("macos".into()),
                workspace_root: Some("/Users/test".into()),
                capabilities: vec!["exec".into()],
                metadata: json!({}),
                policy_digest: "p".into(),
                last_seen_at: None,
            })
            .await
            .unwrap();
        let session = runtime
            .create_session(NewSession {
                id: "sess-1".into(),
                agent_id: id.agent_id.clone(),
                context_id: id.context_id.clone(),
                parent_session_id: None,
                title: "test".into(),
                mount_kind: SessionMountKind::ExistingContext,
            })
            .await
            .unwrap();
        store
            .ensure_thread(NewThread {
                id: "thread-1".into(),
                agent_id: id.agent_id.clone(),
                context_id: id.context_id.clone(),
                session_id: session.id.clone(),
                initiating_principal_id: Some(id.principal_id.clone()),
                root_turn_id: "root-1".into(),
                kind: ThreadKind::Execution,
                executor_kind: "plan".into(),
                executor_id: None,
                target_id: None,
                model_alias: None,
                reasoning_effort: None,
                response_annotations: crate::response_annotations::Protocol::Off,
                supervision: ThreadSupervision::legacy(),
            })
            .await
            .unwrap();
        store
            .ensure_thread_activation(NewThreadActivation {
                id: "act-1".into(),
                agent_id: id.agent_id.clone(),
                context_id: id.context_id.clone(),
                session_id: session.id.clone(),
                initiating_principal_id: Some(id.principal_id.clone()),
                trigger_event_id: "root-1".into(),
                trigger_sequence: 1,
                trigger_kind: "chat/user".into(),
                parent_activation_id: None,
                root_turn_id: "root-1".into(),
            })
            .await
            .unwrap();
        store
            .create_execution_job(NewExecutionJob {
                id: "job-1".into(),
                activation_id: "act-1".into(),
                thread_id: "thread-1".into(),
                agent_id: id.agent_id.clone(),
                context_id: id.context_id.clone(),
                session_id: session.id.clone(),
                initiating_principal_id: Some(id.principal_id.clone()),
                target_id: "edge-node-1".into(),
                tool_call_id: "call-1".into(),
                tool_name: "exec".into(),
                request: json!({"command": "df -h"}),
                retry_safety: ExecutionRetrySafety::Idempotent,
                requires_approval: false,
            })
            .await
            .unwrap();
        let flags = store
            .thread_activity_flags(&id.context_id, &["thread-1".into()])
            .await
            .unwrap();
        assert_eq!(flags.len(), 1);
        assert_eq!(
            flags[0].latest_job_target_id.as_deref(),
            Some("edge-node-1")
        );
    }
}
