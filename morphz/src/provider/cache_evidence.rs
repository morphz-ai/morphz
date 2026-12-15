//! One private observation for one physical request. A provider's "previous"
//! cache-cohort request can belong to an unrelated concurrent thread. Capture
//! the actual ordered request here and compare by thread offline instead.
use super::errors_and_cache::PromptCacheWireSnapshot;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::sync::{Arc, Mutex};

tokio::task_local! {
    static ACTIVE: Attempt;
}

#[derive(Debug, Default, Clone)]
pub(crate) struct Attempt(Arc<Mutex<Option<Value>>>);

impl Attempt {
    pub(crate) async fn run<F: std::future::Future>(self, f: F) -> F::Output {
        ACTIVE.scope(self, f).await
    }

    pub(crate) fn receipt(&self) -> Option<Value> {
        self.0.lock().ok()?.clone().filter(|v| !v.is_null())
    }
}

fn tag(digest: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(&digest[..16])
}

pub(super) fn observe(key: &str, snapshot: &PromptCacheWireSnapshot) {
    let _ = ACTIVE.try_with(|attempt| {
        let Ok(mut slot) = attempt.0.lock() else {
            return;
        };
        // Cap diagnostic bytes independently of the actual request. Powers
        // of two let adjacent requests with different lengths align samples.
        // The final prefix is always retained; gaps must be reported as gaps.
        let n = snapshot.input_items.len();
        let stride = n.div_ceil(128).next_power_of_two();
        let mut chain = Sha256::new();
        chain.update(b"morphz.responses.prefix.v1");
        let mut prefixes = Vec::new();
        for (i, item) in snapshot.input_items.iter().enumerate() {
            chain.update(item.digest);
            if (i + 1) % stride == 0 || i + 1 == n {
                prefixes.push(tag(&chain.clone().finalize()));
            }
        }
        let value = json!({
            "version": 1, "stage": "runtime_responses", "sequence": snapshot.sequence,
            "key": tag(&Sha256::digest(key.as_bytes())),
            "properties": tag(&snapshot.request_properties_digest),
            "request": tag(&snapshot.request_digest), "items": n,
            "stride": stride, "prefixes": prefixes,
        });
        // Do not attribute two different envelopes to a single usage.
        if slot
            .as_ref()
            .is_some_and(|prev| prev["request"] != value["request"])
        {
            *slot = Some(Value::Null);
        } else {
            *slot = Some(value);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::provider::errors_and_cache::prompt_cache_wire_snapshot;

    fn send(rows: Vec<Value>) {
        let body =
            json!({"input":rows,"prompt_cache_key":"private-routing-key","tools":["private-tool"]});
        observe(
            "private-routing-key",
            &prompt_cache_wire_snapshot(&body).unwrap(),
        );
    }

    #[tokio::test]
    async fn interleaved_scopes_keep_distinct_prefixes_and_never_serialize_text() {
        let a = Attempt::default();
        let b = Attempt::default();
        let item = json!({"role":"user","content":"private-body"});
        tokio::join!(
            a.clone().run(async {
                tokio::task::yield_now().await;
                send(vec![item.clone()]);
            }),
            b.clone().run(async {
                send(vec![item.clone(), json!("new")]);
                tokio::task::yield_now().await;
            })
        );
        let x = a.receipt().unwrap();
        let y = b.receipt().unwrap();
        assert_eq!(x["items"], 1);
        assert_eq!(y["items"], 2);
        assert_eq!(x["prefixes"][0], y["prefixes"][0]);
        assert_ne!(x["request"], y["request"]);
        assert!(!x.to_string().contains("private"));
        a.clone()
            .run(async {
                send(vec![json!("different")]);
            })
            .await;
        assert!(a.receipt().is_none());
    }

    #[tokio::test]
    async fn diagnostic_budget_does_not_limit_history() {
        let a = Attempt::default();
        a.clone()
            .run(async {
                send(vec![json!("x"); 1025]);
            })
            .await;
        let x = a.receipt().unwrap();
        assert_eq!(x["items"], 1025);
        assert_eq!(x["stride"], 16);
        assert_eq!(x["prefixes"].as_array().unwrap().len(), 65);
        assert!(x.to_string().len() < 4096);
    }
}
