use super::*;
use crate::orchestrator::orchestrator::{
    approval_resolution_from_decision, covering_capability_lease_grant,
    ensure_approved_capability_lease, DurableApprovalServices,
};
use crate::permission::{
    ApprovalRequirement, PermissionBroker, PermissionConfig, PermissionMode, PermissionProfile,
};
use std::sync::atomic::{AtomicUsize, Ordering};

#[derive(Default)]
struct Reviews(AtomicUsize);

#[async_trait::async_trait]
impl ApprovalProvider for Reviews {
    async fn review(
        &self,
        request: &ApprovalRequest,
    ) -> Result<ApprovalDecision, Box<dyn std::error::Error + Send + Sync>> {
        self.0.fetch_add(1, Ordering::SeqCst);
        let offer = request.lease_offer.as_ref().unwrap();
        assert_eq!(
            offer.capabilities,
            ["computer_use:app_interaction:400-123-456"]
        );
        Ok(ApprovalDecision::AllowLease {
            rationale: "Synthetic navigation task".into(),
            risk_tags: vec![],
        })
    }
}

#[tokio::test]
async fn computer_use_one_review_for_navigation_across_windows_of_one_application() {
    let db = crate::test_sqlite::TempSqliteDb::new().unwrap();
    let store = Arc::new(SqliteStore::new(db.path().to_str().unwrap()).await.unwrap());
    let (runtime, _) = fixture(store.clone()).await;
    let (job, pending) = seed_operation(
        &runtime,
        "control",
        ApprovalStatus::PendingAuto,
        ApprovalScope::Thread,
        Some("focus"),
    )
    .await;
    let reviews = Arc::new(Reviews::default());
    let profile = PermissionProfile::from_config(&PermissionConfig {
        mode: PermissionMode::AutoReview,
        ..Default::default()
    })
    .unwrap();
    let broker = Arc::new(PermissionBroker::new(Arc::new(profile), reviews.clone()));
    let services = DurableApprovalServices::new(
        broker.clone(),
        store.clone(),
        store.clone(),
        store.clone(),
        HumanApprovalHub::default(),
        true,
        true,
        3600,
    );
    let target = runtime
        .inner
        .store
        .get_execution_target(&job.target_id)
        .await
        .unwrap()
        .unwrap();
    let thread = runtime
        .inner
        .store
        .get_thread(&job.thread_id)
        .await
        .unwrap()
        .unwrap();
    let mut request = runtime
        .get_pending_approval(&pending.id)
        .await
        .unwrap()
        .unwrap()
        .request;
    request.lease_offer.as_mut().unwrap().policy_digest =
        crate::approval::capability_lease_policy_digest(
            &broker.policy_digest(),
            &target.policy_digest,
        );
    let decision = broker.review_automatic(&request).await.unwrap();
    let resolution =
        approval_resolution_from_decision(decision, request.lease_offer.as_ref()).unwrap();
    runtime
        .inner
        .store
        .commit_approval_decision(&pending.id, pending.revision, resolution)
        .await
        .unwrap();
    let approved = runtime
        .inner
        .store
        .get_approval(&pending.id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(approved.status, ApprovalStatus::Allowed);
    ensure_approved_capability_lease(&services, &approved, request.lease_offer.as_ref(), None)
        .await
        .unwrap();
    for (action, covered) in [
        ("focus:52-400-123-456", true),
        ("observe:52-400-123-456", true),
        ("click:52-400-123-456", true),
        ("observe:99-400-123-456", true),
        ("scroll:99-400-123-456", true),
        ("press:99-400-123-456", true),
        ("double_click:99-400-123-456", true),
        ("click:52-401-123-456", false),
        ("click:52-400-123-457", false),
        ("click:52-400-123-456:other", false),
        ("shortcut:52-400-123-456:command+q", false),
        ("clipboard_read:52-400-123-456", false),
        ("type:52-400-123-456", false),
    ] {
        let need = ApprovalRequirement {
            action: ApprovalAction::ToolOperation {
                tool: "computer_use".into(),
                operation: action.into(),
                target: None,
            },
            requested: CapabilityDelta::default(),
            requested_scope: ApprovalScope::Thread,
            justification: "Navigate".into(),
        };
        let grant =
            covering_capability_lease_grant(&services, &need, "alice", &thread, None, &target)
                .await
                .unwrap();
        assert_eq!(grant.is_some(), covered, "{action}");
        if covered {
            assert_eq!(grant.unwrap().action, need.action);
            let mut another = thread.clone();
            another.id.push_str("-another");
            assert!(covering_capability_lease_grant(
                &services, &need, "alice", &another, None, &target
            )
            .await
            .unwrap()
            .is_none());
            assert!(covering_capability_lease_grant(
                &services, &need, "other", &thread, None, &target
            )
            .await
            .unwrap()
            .is_none());
        }
    }
    assert_eq!(reviews.0.load(Ordering::SeqCst), 1);
}
