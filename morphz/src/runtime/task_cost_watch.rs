use super::*;
use crate::context_economics::{CostReport, TaskCosts};
use std::sync::Mutex;

#[derive(Default)]
struct Watch {
    task: Mutex<Option<TaskCosts>>,
    gap: AtomicBool,
}

/// Local observation of one new, independently rooted message. This is not a
/// completion or acceptance signal. A duplicate submission or a remote worker
/// requires ordered replay of the authorized durable facts instead.
pub struct TaskCostWatch {
    state: Arc<Watch>,
    bus: Weak<InMemoryEventBus>,
    subscriptions: Vec<String>,
}

impl TaskCostWatch {
    /// Returns None until the exact message has been observed. No storage I/O.
    pub fn report(&self) -> Option<CostReport> {
        let mut report = self.state.task.lock().ok()?.as_ref()?.report();
        report.incomplete |= self.state.gap.load(Ordering::Acquire);
        Some(report)
    }
}
impl Drop for TaskCostWatch {
    fn drop(&mut self) {
        if let Some(bus) = self.bus.upgrade() {
            for id in &self.subscriptions {
                bus.unsubscribe(id);
            }
        }
    }
}
impl SessionHandle {
    /// Register before send, using the same new client_message_id. No polling,
    /// Event queue, inference, storage reads or wait on a contended observer.
    pub fn watch_task_costs(&self, client_message_id: &str) -> Result<TaskCostWatch, RuntimeError> {
        validate_client_message_id(client_message_id)?;
        let bus = &self.runtime.inner.bus;
        let state = Arc::new(Watch::default());
        let sink = state.clone();
        let session = self.id.clone();
        let message = client_message_id.to_owned();
        let handler: crate::event::EventHandler = Arc::new(move |event| {
            let field = |name: &str| {
                event
                    .payload
                    .get(name)
                    .and_then(Value::as_str)
                    .unwrap_or_default()
            };
            if let Ok(mut guard) = sink.task.try_lock() {
                if let Some(task) = guard.as_mut() {
                    task.observe(&event);
                } else if event.topic == "chat/user_message"
                    && field("session_id") == session
                    && field("client_message_id") == message
                {
                    *guard = Some(TaskCosts::new(field("context_id"), &session, &event.id));
                }
            } else {
                sink.gap.store(true, Ordering::Release);
            }
            Box::pin(async { Ok(()) })
        });
        let subscriptions = [
            "runtime/cognitive_branch_committed",
            "runtime/model_attempt_state",
            "runtime/model_usage",
            "chat/user_message",
        ]
        .into_iter()
        .map(|topic| bus.subscribe_ordered_observer(topic.into(), handler.clone()))
        .collect();
        Ok(TaskCostWatch {
            state,
            bus: Arc::downgrade(bus),
            subscriptions,
        })
    }
}
