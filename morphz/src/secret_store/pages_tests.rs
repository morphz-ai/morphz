use super::*;
use std::sync::atomic::{AtomicUsize, Ordering};

#[derive(Default)]
struct CountingBackend {
    reads: AtomicUsize,
    discoveries: AtomicUsize,
}
impl SecretValueBackend for CountingBackend {
    fn backend_id(&self) -> &'static str {
        "counting"
    }
    fn storage_kind(&self) -> &'static str {
        "test"
    }
    fn put(&self, _: &str, _: &str) -> Result<(), String> {
        Ok(())
    }
    fn get(&self, _: &str) -> Result<Option<String>, String> {
        self.reads.fetch_add(1, Ordering::SeqCst);
        Err("opening metadata must not get values".into())
    }
    fn delete(&self, _: &str) -> Result<bool, String> {
        Ok(false)
    }
    fn supports_import(&self) -> bool {
        true
    }
    fn list_aliases(&self) -> Result<Vec<String>, String> {
        panic!("unbounded discovery must not be used")
    }
    fn alias_page(&self, cursor: Option<&str>, limit: usize) -> Result<AliasPage, SecretPageError> {
        self.discoveries.fetch_add(1, Ordering::SeqCst);
        assert_eq!(limit, 7);
        assert_eq!(cursor, Some("source-next"));
        Ok(AliasPage {
            names: vec!["MANAGED_0000".into(), "UNMANAGED".into()],
            has_more: true,
            next_cursor: Some("source-next-2".into()),
        })
    }
}

#[test]
fn metadata_pages_and_descriptors_never_probe_values_or_discover_aliases() {
    let directory = tempfile::tempdir().unwrap();
    let backend = Arc::new(CountingBackend::default());
    let store = SecretStore::new(directory.path().join("metadata.json"), backend.clone()).unwrap();
    let now = chrono::Utc::now();
    for i in 0..5000 {
        let name = format!("MANAGED_{i:04}");
        store.catalog.write().unwrap().insert(
            name.clone(),
            ManagedSecret {
                secret_ref: format!("secret://runtime/{name}"),
                name,
                scope_kind: SecretScopeKind::Runtime,
                scope_id: None,
                value_backend: "counting".into(),
                created_at: now,
                updated_at: now,
            },
        );
    }
    let first = store.metadata_page(None, 7).unwrap();
    assert_eq!(first.items.len(), 7);
    assert!(first.has_more);
    let second = store
        .metadata_page(first.next_cursor.as_deref(), 7)
        .unwrap();
    assert_eq!(second.items[0].name, "MANAGED_0007");
    assert_ne!(first.next_cursor, second.next_cursor);
    assert!(store.metadata_page(Some("not-a-cursor"), 7).is_err());
    assert!(store.metadata_page(None, 101).is_err());
    assert_eq!(
        store.metadata("MANAGED_4999").unwrap().unwrap().name,
        "MANAGED_4999"
    );
    let descriptors = store.backend_descriptors(None, 7).unwrap();
    assert_eq!(descriptors.items[0]["checked"], false);
    assert_eq!(descriptors.items[0]["available"], serde_json::Value::Null);
    assert_eq!(backend.reads.load(Ordering::SeqCst), 0);
    assert_eq!(backend.discoveries.load(Ordering::SeqCst), 0);
    let page = store
        .import_page("counting", Some("source-next"), 7)
        .unwrap();
    assert_eq!(page.items.len(), 1);
    assert_eq!(page.items[0].name, "UNMANAGED");
    assert!(page.has_more);
    assert_eq!(page.next_cursor.as_deref(), Some("source-next-2"));
    assert_eq!(backend.reads.load(Ordering::SeqCst), 0);
    assert_eq!(backend.discoveries.load(Ordering::SeqCst), 1);
}

#[test]
fn explicit_environment_discovery_is_byte_bounded_and_rejects_changed_sources() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("env");
    let text = format!(
        "FIRST={}\nSECOND=do-not-return-this-value\nTHIRD=value\n",
        "x".repeat(180000)
    );
    std::fs::write(&path, text).unwrap();
    let backend = HostEnvFileSecretBackend::new(&path);
    let first = backend.read_alias_page(None, 1).unwrap();
    assert_eq!(first.names, vec!["FIRST"]);
    assert!(first.has_more);
    let mut cursor = first.next_cursor.clone();
    let mut names = Vec::new();
    let mut pages = 0;
    while let Some(next) = cursor {
        let page = backend.read_alias_page(Some(&next), 1).unwrap();
        assert_ne!(page.next_cursor.as_deref(), Some(next.as_str()));
        assert!(serde_json::to_string(&page).unwrap().len() < 8192);
        names.extend(page.names);
        cursor = page.next_cursor;
        pages += 1;
        assert!(pages < 8);
    }
    assert_eq!(names, vec!["SECOND", "THIRD"]);
    std::fs::write(&path, "CHANGED=value\n").unwrap();
    assert!(backend
        .read_alias_page(first.next_cursor.as_deref(), 1)
        .is_err());
}

#[test]
fn recent_audit_reads_a_bounded_tail_and_does_not_hide_corrupt_records() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("audit");
    let mut text = String::new();
    let now = chrono::Utc::now();
    for i in 0..6000 {
        let record = SecretUseAuditRecord {
            name: format!("AUDIT_{i}"),
            secret_ref: format!("secret://runtime/AUDIT_{i}"),
            value_backend: "test".into(),
            context_id: None,
            session_id: None,
            objective_id: None,
            target_id: None,
            used_at: now,
        };
        text.push_str(&serde_json::to_string(&record).unwrap());
        text.push('\n');
    }
    std::fs::write(&path, &text).unwrap();
    let recent = pages::recent_audit_tail(&path, 7).unwrap();
    assert_eq!(recent.len(), 7);
    assert_eq!(recent[0].name, "AUDIT_5999");
    assert_eq!(recent[6].name, "AUDIT_5993");
    text.push_str("{broken\n");
    std::fs::write(&path, text).unwrap();
    assert!(pages::recent_audit_tail(&path, 7).is_err());
}

#[test]
fn forged_alias_cursor_cannot_expose_a_value_suffix_as_a_name() {
    use base64::Engine;
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("env");
    std::fs::write(&path, "ONE=SECRET_PREFIX=value\nTWO=value\n").unwrap();
    let backend = HostEnvFileSecretBackend::new(&path);
    let page = backend.read_alias_page(None, 1).unwrap();
    let raw = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(page.next_cursor.unwrap())
        .unwrap();
    let mut cursor: serde_json::Value = serde_json::from_slice(&raw).unwrap();
    cursor["offset"] = serde_json::json!(4);
    cursor["discard_line"] = serde_json::json!(false);
    let forged = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .encode(serde_json::to_vec(&cursor).unwrap());
    assert!(matches!(
        backend.read_alias_page(Some(&forged), 1),
        Err(SecretPageError::InvalidArgument(_))
    ));
}

#[test]
fn an_oversized_secret_lookahead_does_not_hide_the_valid_preceding_page() {
    let directory = tempfile::tempdir().unwrap();
    let store = SecretStore::new(
        directory.path().join("metadata"),
        Arc::new(CountingBackend::default()),
    )
    .unwrap();
    let now = chrono::Utc::now();
    for (name, scope_id) in [("A", None), ("B", Some("x".repeat(4097)))] {
        store.catalog.write().unwrap().insert(
            name.into(),
            ManagedSecret {
                name: name.into(),
                secret_ref: format!("secret://runtime/{name}"),
                scope_kind: SecretScopeKind::Runtime,
                scope_id,
                value_backend: "counting".into(),
                created_at: now,
                updated_at: now,
            },
        );
    }
    let first = store.metadata_page(None, 1).unwrap();
    assert_eq!(first.items[0].name, "A");
    assert!(first.has_more);
    assert!(store
        .metadata_page(first.next_cursor.as_deref(), 1)
        .is_err());
    assert_eq!(
        store
            .metadata("B")
            .unwrap()
            .unwrap()
            .scope_id
            .unwrap()
            .len(),
        4097
    );
}
