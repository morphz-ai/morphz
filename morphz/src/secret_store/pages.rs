//! Operator metadata pages and explicit bounded external alias discovery.
use super::*;
use crate::memory::product_page::{CursorPage, ReadPage};

#[derive(Debug)]
pub enum SecretPageError {
    InvalidArgument(String),
    SourceChanged,
    Backend(String),
}
impl std::fmt::Display for SecretPageError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::InvalidArgument(message) | Self::Backend(message) => f.write_str(message),
            Self::SourceChanged => f.write_str("alias source changed; restart discovery"),
        }
    }
}
impl std::error::Error for SecretPageError {}
impl From<String> for SecretPageError {
    fn from(message: String) -> Self {
        Self::Backend(message)
    }
}
impl From<&str> for SecretPageError {
    fn from(message: &str) -> Self {
        Self::Backend(message.into())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AliasPage {
    pub names: Vec<String>,
    pub has_more: bool,
    pub next_cursor: Option<String>,
}
#[derive(Debug, Serialize, Deserialize)]
struct AliasCursor {
    signature: String,
    offset: u64,
    discard_line: bool,
}

impl SecretStore {
    pub fn metadata(&self, name: &str) -> Result<Option<ManagedSecret>, String> {
        validate_name(name)?;
        Ok(self
            .catalog
            .read()
            .map_err(|_| "Secret catalog lock is poisoned")?
            .get(name)
            .cloned())
    }
    pub fn metadata_page(
        &self,
        cursor: Option<&str>,
        limit: usize,
    ) -> Result<CursorPage<ManagedSecret>, String> {
        use std::ops::Bound::{Excluded, Unbounded};
        let page = ReadPage::new("managed-secrets".into(), cursor.map(str::to_owned), limit);
        let key = page.key().map_err(|e| e.to_string())?;
        let catalog = self
            .catalog
            .read()
            .map_err(|_| "Secret catalog lock is poisoned")?;
        let after = key.as_ref().map(|key| key.id.as_str()).unwrap_or("");
        let mut rows = Vec::new();
        let mut selected = catalog.range::<str, _>((Excluded(after), Unbounded));
        for (_, row) in selected.by_ref().take(limit) {
            if row.scope_id.as_ref().is_some_and(|id| id.len() > 4096) {
                return Err(format!(
                    "Secret metadata '{}' exceeds its byte budget; inspect the exact name",
                    row.name
                ));
            }
            rows.push(row.clone());
        }
        let more = selected.next().is_some();
        let mut result = page
            .finish(rows, |row| (String::new(), row.name.clone()))
            .map_err(|error| error.to_string())?;
        if more && !result.has_more {
            result.has_more = true;
            result.next_cursor = result
                .items
                .last()
                .map(|row| page.cursor(String::new(), row.name.clone()));
        }
        Ok(result)
    }
    /// No value reads or health probes. Availability is unknown until an
    /// actual operation establishes it; merely opening the page must not
    /// launch an OS credential prompt.
    pub fn backend_descriptors(
        &self,
        cursor: Option<&str>,
        limit: usize,
    ) -> Result<CursorPage<serde_json::Value>, String> {
        use std::ops::Bound::{Excluded, Unbounded};
        let page = ReadPage::new("secret-backends".into(), cursor.map(str::to_owned), limit);
        let key = page.key().map_err(|e| e.to_string())?;
        let after = key.as_ref().map(|key| key.id.as_str()).unwrap_or("");
        let rows=self.backends.range::<str,_>((Excluded(after),Unbounded)).take(limit+1).map(|(_,backend)|serde_json::json!({
            "id":backend.backend_id(),"storage_kind":backend.storage_kind(),"supports_import":backend.supports_import(),
            "available":null,"writable":null,"checked":false,"detail":backend.status_detail(),
        })).collect();
        page.finish(rows, |row| {
            (
                String::new(),
                row["id"].as_str().expect("backend id").into(),
            )
        })
        .map_err(|e| e.to_string())
    }
    pub fn import_page(
        &self,
        backend_id: &str,
        cursor: Option<&str>,
        limit: usize,
    ) -> Result<CursorPage<SecretImportCandidate>, SecretPageError> {
        if !(1..=100).contains(&limit) {
            return Err(SecretPageError::InvalidArgument(
                "invalid Secret import page limit".into(),
            ));
        }
        let backend = self.backends.get(backend_id).cloned().ok_or_else(|| {
            SecretPageError::InvalidArgument("unknown Secret import backend".into())
        })?;
        if !backend.supports_import() {
            return Err(SecretPageError::InvalidArgument(
                "Secret backend does not support alias import".into(),
            ));
        }
        let id = backend_id.to_owned();
        let cursor = cursor.map(str::to_owned);
        let page = self.run_backend_operation(backend_id, "read alias page", move || {
            Ok(backend.alias_page(cursor.as_deref(), limit))
        })??;
        let catalog = self
            .catalog
            .read()
            .map_err(|_| "Secret catalog lock is poisoned")?;
        let items = page
            .names
            .into_iter()
            .filter(|name| !catalog.contains_key(name))
            .map(|name| SecretImportCandidate {
                name,
                value_backend: id.clone(),
            })
            .collect();
        Ok(CursorPage {
            items,
            has_more: page.has_more,
            next_cursor: page.next_cursor,
        })
    }
}

impl HostEnvFileSecretBackend {
    pub(super) fn read_alias_page(
        &self,
        cursor: Option<&str>,
        limit: usize,
    ) -> Result<AliasPage, SecretPageError> {
        use base64::Engine;
        use std::io::{BufRead, Read, Seek, SeekFrom};
        if !(1..=100).contains(&limit) {
            return Err(SecretPageError::InvalidArgument(
                "invalid alias page limit".into(),
            ));
        }
        let _guard = self
            .lock
            .lock()
            .map_err(|_| "Morphz environment file lock is poisoned")?;
        let mut file = match fs::File::open(&self.path) {
            Ok(file) => file,
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                if cursor.is_some() {
                    return Err(SecretPageError::SourceChanged);
                }
                return Ok(AliasPage {
                    names: vec![],
                    has_more: false,
                    next_cursor: None,
                });
            }
            Err(error) => return Err(error.to_string().into()),
        };
        let meta = file.metadata().map_err(|e| e.to_string())?;
        let signature = format!(
            "{}:{}:{}",
            self.path.display(),
            meta.len(),
            meta.modified()
                .map_err(|e| e.to_string())?
                .duration_since(std::time::UNIX_EPOCH)
                .map_err(|e| e.to_string())?
                .as_nanos()
        );
        let mut key = match cursor {
            Some(raw) => {
                if raw.len() > 8192 {
                    return Err(SecretPageError::InvalidArgument(
                        "invalid alias cursor".into(),
                    ));
                }
                let key: AliasCursor = serde_json::from_slice(
                    &base64::engine::general_purpose::URL_SAFE_NO_PAD
                        .decode(raw)
                        .map_err(|_| {
                            SecretPageError::InvalidArgument("invalid alias cursor".into())
                        })?,
                )
                .map_err(|_| SecretPageError::InvalidArgument("invalid alias cursor".into()))?;
                if key.signature != signature || key.offset > meta.len() {
                    return Err(SecretPageError::SourceChanged);
                }
                key
            }
            None => AliasCursor {
                signature,
                offset: 0,
                discard_line: false,
            },
        };
        // The cursor is ordering data, never permission to treat a secret's
        // value suffix as an alias. A non-discarding seek must start a real
        // physical line; forged offsets inside values are rejected.
        if key.offset > 0 && !key.discard_line {
            file.seek(SeekFrom::Start(key.offset - 1))
                .map_err(|error| error.to_string())?;
            let mut previous = [0u8; 1];
            file.read_exact(&mut previous)
                .map_err(|error| error.to_string())?;
            if previous[0] != b'\n' {
                return Err(SecretPageError::InvalidArgument(
                    "alias cursor is not at a line boundary".into(),
                ));
            }
        }
        file.seek(SeekFrom::Start(key.offset))
            .map_err(|e| e.to_string())?;
        let mut reader = std::io::BufReader::new(file);
        let mut names = Vec::new();
        const ALIAS_PAGE_BUDGET_BYTES: usize = 64 * 1024;
        let mut budget = ALIAS_PAGE_BUDGET_BYTES;
        while budget > 0 && names.len() < limit {
            let mut line = zeroize::Zeroizing::new(Vec::new());
            let count = (&mut reader)
                .take(budget as u64)
                .read_until(b'\n', &mut line)
                .map_err(|e| e.to_string())?;
            if count == 0 {
                break;
            }
            if !key.discard_line
                && line.last() != Some(&b'\n')
                && !line.contains(&b'=')
                && count == budget
                && budget < ALIAS_PAGE_BUDGET_BYTES
            {
                // The page byte budget expired before '=' on a line that started
                // at a clean line boundary; leave key.offset at that line start
                // so the next page reads the full alias without losing it.
                break;
            }
            budget -= count;
            key.offset += count as u64;
            if !key.discard_line {
                // Alias discovery never returns or logs values. Even an
                // oversized value consumes only this page's byte allowance.
                if let Some(end) = line.iter().position(|byte| *byte == b'=') {
                    if let Ok(prefix) = std::str::from_utf8(&line[..=end]) {
                        if let Some(name) = env_assignment_name(prefix) {
                            names.push(name.to_owned());
                        }
                    }
                }
            }
            key.discard_line = line.last() != Some(&b'\n');
        }
        let after = reader.get_ref().metadata().map_err(|e| e.to_string())?;
        if after.len() != meta.len() || after.modified().ok() != meta.modified().ok() {
            return Err(SecretPageError::SourceChanged);
        }
        let has_more = key.offset < meta.len();
        let next_cursor = if has_more {
            Some(
                base64::engine::general_purpose::URL_SAFE_NO_PAD
                    .encode(serde_json::to_vec(&key).map_err(|e| e.to_string())?),
            )
        } else {
            None
        };
        Ok(AliasPage {
            names,
            has_more,
            next_cursor,
        })
    }
}

/// Fixed recent-N audit snapshot: seek from the tail, bounded bytes and rows.
/// It is not advertised as the full audit history.
pub(super) fn recent_audit_tail(
    path: &Path,
    limit: usize,
) -> Result<Vec<SecretUseAuditRecord>, String> {
    use std::io::{Read, Seek, SeekFrom};
    let mut file = match fs::File::open(path) {
        Ok(file) => file,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(vec![]),
        Err(e) => return Err(e.to_string()),
    };
    let len = file.metadata().map_err(|e| e.to_string())?.len();
    let start = len.saturating_sub(256 * 1024);
    file.seek(SeekFrom::Start(start))
        .map_err(|e| e.to_string())?;
    let mut bytes = Vec::new();
    file.take(256 * 1024)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    let complete_start = if start > 0 {
        bytes
            .iter()
            .position(|byte| *byte == b'\n')
            .map(|offset| offset + 1)
            .ok_or("Secret audit record exceeds byte budget")?
    } else {
        0
    };
    let mut records = Vec::new();
    for line in bytes[complete_start..]
        .rsplit(|byte| *byte == b'\n')
        .filter(|line| !line.is_empty())
        .take(limit.clamp(1, 500))
    {
        records.push(
            serde_json::from_slice(line)
                .map_err(|_| "Secret usage audit contains an invalid record")?,
        );
    }
    if records.len() < limit.clamp(1, 500) && start > 0 {
        return Err("recent Secret audit snapshot exceeds its byte budget".into());
    }
    Ok(records)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn alias_crossing_64kib_page_boundary_before_equals_is_not_dropped() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(".env");
        // Put FIRST_KEY plus padding so SECOND_BOUNDARY_KEY starts right before the 64 KiB boundary
        // and its '=' sign crosses past byte 65536.
        let mut content = String::from("FIRST_KEY=");
        while content.len() < (64 * 1024) - 8 {
            content.push('x');
        }
        content.push('\n');
        content.push_str("SECOND_BOUNDARY_KEY=value2\nTHIRD_KEY=value3\n");
        std::fs::write(&path, &content).unwrap();

        let backend = HostEnvFileSecretBackend::new(&path);
        let mut seen = Vec::new();
        let mut cursor = None;
        for _ in 0..10 {
            let page = backend.read_alias_page(cursor.as_deref(), 50).unwrap();
            seen.extend(page.names);
            if !page.has_more {
                break;
            }
            cursor = page.next_cursor;
        }
        assert_eq!(
            seen,
            vec!["FIRST_KEY", "SECOND_BOUNDARY_KEY", "THIRD_KEY"],
            "alias crossing the 64 KiB page budget before '=' must not be silently dropped"
        );
    }
}
