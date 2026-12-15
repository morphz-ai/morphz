//! Coordinate capacity-driven maintenance before inference. This is an advisory
//! assignment, never permission to write Mind. Every context_tx still passes
//! ordinary admission, principal, version and conflict checks.
use super::*;
use crate::context_economics::MaintenanceAssignment;

/// Only called in the warning band. Keep two steps of recent growth in hand,
/// with at least a quarter of the maintenance reserve as forecasting error.
/// A cold or incomparable request receives the ordinary 80% warning. We never
/// promote or demote an admission/critical decision based on this forecast.
fn warning_due(pressure: &ContextPressure, recent: Option<(usize, usize)>) -> bool {
    let Some((last, growth)) = recent else {
        return true;
    };
    let next = growth.max(pressure.estimated_tokens.saturating_sub(last));
    let lead = next
        .saturating_mul(2)
        .max(pressure.maintenance_reserve.div_ceil(4));
    let critical = pressure
        .hard_limit
        .saturating_sub(pressure.maintenance_reserve);
    pressure.estimated_tokens.saturating_add(lead) >= critical
}

pub(super) struct Lease {
    gate: Arc<ContextMaintenanceGate>,
    // The attempt owns the guard. Cancellation, timeouts, refusal, provider
    // failure and all early returns release it without a polling task.
    _owner: tokio::sync::OwnedMutexGuard<()>,
}

impl Lease {
    pub(super) fn committed(self) {
        self.gate.completed_epoch.fetch_add(1, Ordering::AcqRel);
    }
}

impl ContextMaintenanceGate {
    pub(super) async fn claim(
        self: &Arc<Self>,
        observed: u64,
        required: bool,
    ) -> Result<Option<Lease>, DynError> {
        let owner = if required {
            Arc::clone(&self.owner).lock_owned().await
        } else {
            let Ok(guard) = Arc::clone(&self.owner).try_lock_owned() else {
                return Ok(None);
            };
            guard
        };
        // The projection can predate a commit even when we never queued.
        // Rebind the Activation and remeasure its own view before any call.
        if self.completed_epoch.load(Ordering::Acquire) != observed {
            return Err(Box::new(RefreshContextAfterConcurrentMaintenance));
        }
        Ok(Some(Lease {
            gate: Arc::clone(self),
            _owner: owner,
        }))
    }
}

impl Orchestrator {
    pub(super) fn maintenance_gate(&self, context_id: &str) -> Arc<ContextMaintenanceGate> {
        Arc::clone(
            self.context_maintenance_gates
                .entry(context_id.to_owned())
                .or_default()
                .value(),
        )
    }

    pub(super) async fn plan_maintenance(
        &self,
        context: &ContextView,
        measurement: Option<&PromptTokenCount>,
        eligible: bool,
        epoch: u64,
    ) -> Result<(Option<MaintenanceAssignment>, Option<Lease>), DynError> {
        let pressure = &context.pressure;
        if !matches!(pressure.level.as_str(), "warning" | "critical") {
            return Ok((None, None));
        }
        if !eligible {
            return Ok((Some(MaintenanceAssignment::Ineligible), None));
        }
        let required = pressure.level == "critical";
        let recent = measurement.and_then(|count| {
            let key = (
                context.context_id.clone(),
                context.active_session_id.clone(),
                count.model.clone(),
                local_counter_source(&count.source),
            );
            let anchor = self.prompt_usage_anchors.get(&key)?;
            (anchor.actual_input_tokens > 0 && anchor.calibration_shape == count.calibration_shape)
                .then_some((anchor.actual_input_tokens, anchor.growth))
        });
        let due = required || warning_due(pressure, recent);
        let lease = if due {
            self.maintenance_gate(&context.context_id)
                .claim(epoch, required)
                .await?
        } else {
            None
        };
        let decision = if required {
            MaintenanceAssignment::Critical
        } else if !due {
            MaintenanceAssignment::Headroom
        } else if lease.is_none() {
            MaintenanceAssignment::Peer
        } else {
            MaintenanceAssignment::Owner
        };
        tracing::info!(
            event_code = "orchestrator.context_pressure.assignment",
            context_id = %context.context_id,
            session_id = %context.active_session_id,
            version = context.state.version,
            level = %pressure.level,
            estimated = pressure.estimated_tokens,
            ?decision,
            "Evaluated shared Context maintenance before inference"
        );
        Ok((Some(decision), lease))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pressure(n: usize) -> ContextPressure {
        ContextPressure {
            level: "warning".into(),
            estimated_tokens: n,
            token_source: "counter".into(),
            token_accuracy: "exact".into(),
            token_scope: "full-work-prompt".into(),
            token_model: None,
            soft_limit: 209_716,
            hard_limit: 262_144,
            maintenance_reserve: 32_768,
            active_frames: 1,
            active_observations: 42,
        }
    }

    #[test]
    fn warning_following_slow_growth_can_wait_but_spikes_and_low_headroom_cannot() {
        let p = pressure(211_440);
        assert!(warning_due(&p, None));
        assert!(!warning_due(&p, Some((208_400, 2_600))));
        assert!(warning_due(&p, Some((185_376, 100))));
        assert!(warning_due(&p, Some((210_000, 9_000))));
        assert!(warning_due(&pressure(221_184), Some((221_183, 0))));
        assert!(warning_due(&pressure(219_000), Some((0, usize::MAX))));
    }

    #[tokio::test]
    async fn warning_is_nonblocking_and_old_projections_recheck_after_commit() {
        let gate = Arc::new(ContextMaintenanceGate::default());
        let a = gate.claim(0, false).await.unwrap().unwrap();
        assert!(gate.claim(0, false).await.unwrap().is_none());
        let waiting = Arc::clone(&gate);
        let critical = tokio::spawn(async move { waiting.claim(0, true).await });
        tokio::task::yield_now().await;
        assert!(!critical.is_finished());
        a.committed();
        assert!(
            matches!(critical.await.unwrap(), Err(e) if e.is::<RefreshContextAfterConcurrentMaintenance>())
        );
        assert!(
            matches!(gate.claim(0, false).await, Err(e) if e.is::<RefreshContextAfterConcurrentMaintenance>())
        );
        assert!(gate.claim(1, false).await.unwrap().is_some());
    }

    #[tokio::test]
    async fn timed_out_or_cancelled_owner_cannot_strand_a_context() {
        let gate = Arc::new(ContextMaintenanceGate::default());
        let hang = async {
            let _owner = gate.claim(0, false).await.unwrap().unwrap();
            std::future::pending::<()>().await
        };
        assert!(tokio::time::timeout(Duration::from_millis(10), hang)
            .await
            .is_err());
        let owner = gate.claim(0, false).await.unwrap().unwrap();
        let task = tokio::spawn(async move {
            let _owner = owner;
            std::future::pending::<()>().await
        });
        task.abort();
        let _ = task.await;
        assert!(gate.claim(0, false).await.unwrap().is_some());
    }
}
