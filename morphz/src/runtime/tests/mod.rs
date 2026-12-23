pub(in crate::runtime::tests) use super::*;
pub(in crate::runtime::tests) use crate::config::{ProviderConfig, ProviderModelConfig};
pub(in crate::runtime::tests) use crate::llm::{Message, Response, ToolCallRepr, ToolDefinition};
pub(in crate::runtime::tests) use crate::memory::{
    ActivationStore as _, ScheduleStatus, SessionDirectoryStore as _,
};
pub(in crate::runtime::tests) use crate::permission::PermissionMode;
pub(in crate::runtime::tests) use crate::sdk::MessageAttachmentInput;
pub(in crate::runtime::tests) use crate::test_sqlite::TempSqliteDb;
pub(in crate::runtime::tests) use tempfile::NamedTempFile;

mod approvals_and_delivery;
mod cognitive_fork;
mod cognitive_versions;
mod computer_approval;
mod core_and_ingress;
mod delta_pressure;
mod economics;
mod native_audio;
mod objectives_and_streaming;
mod scheduler_and_harnesses;
mod support;
mod write_roots;

pub(super) use self::support::complete_scripted_with_options;
pub(in crate::runtime::tests) use self::support::*;

#[tokio::test]
async fn runtime_builder_selects_postgres_only_when_explicitly_configured() {
    isolated_storage_builder_case(
        "runtime::tests::runtime_builder_selects_postgres_only_when_explicitly_configured",
        "postgres-context-db",
    )
    .await;
}

#[tokio::test]
async fn runtime_builder_keeps_sqlite_when_only_postgres_url_is_present() {
    isolated_storage_builder_case(
        "runtime::tests::runtime_builder_keeps_sqlite_when_only_postgres_url_is_present",
        "sqlite",
    )
    .await;
}

// The public builder deliberately reads a named environment credential.
// Exercise that path in a private process instead of mutating the global
// environment of concurrent tests or injecting a Store that bypasses it.
pub(super) async fn isolated_storage_builder_case(test_name: &str, scenario: &str) {
    const CHILD_ENV: &str = "MORPHZ_STORAGE_BUILDER_TEST_CHILD";
    if std::env::var(CHILD_ENV).as_deref() == Ok(test_name) {
        if scenario == "historical-fork" {
            Box::pin(cognitive_fork::history::exercise(true, true))
                .await
                .unwrap();
            return;
        }
        if scenario == "wechat-personal-fork" {
            Box::pin(cognitive_fork::history::run_case(true, false, true))
                .await
                .unwrap();
            return;
        }
        if scenario == "detached-restart" {
            Box::pin(super::scheduler_lifecycle_tests::detached_restart(true)).await;
            return;
        }
        if scenario.starts_with("fork-restart-") {
            let unknown = scenario == "fork-restart-uncertain";
            tokio::task::spawn_blocking(move || cognitive_fork::restart_case(true, unknown))
                .await
                .unwrap()
                .unwrap();
            return;
        }
        if scenario.starts_with("fork-wire-") {
            Box::pin(cognitive_fork::wire_case(scenario == "fork-wire-responses"))
                .await
                .unwrap();
            return;
        }
        if scenario == "fork-scaling" {
            Box::pin(cognitive_fork::exercise_case(true, true))
                .await
                .unwrap();
            return;
        }
        if scenario == "fork" {
            Box::pin(cognitive_fork::exercise(true)).await.unwrap();
            return;
        }
        if scenario == "versions" {
            // The builder and the multi-stage native fixture both own large
            // futures in debug builds. Do not inline both on libtest's stack.
            Box::pin(cognitive_versions::exercise(true)).await.unwrap();
            return;
        }
        let directory = tempfile::tempdir().unwrap();
        let mut config = AppConfig::default();
        config.permissions.workspace_root = directory.path().to_string_lossy().into_owned();
        config.background_task.artifact_dir = directory
            .path()
            .join("artifacts")
            .to_string_lossy()
            .into_owned();
        let database = directory.path().join("runtime.sqlite");
        config.storage.sqlite.path = database.to_string_lossy().into_owned();
        config.storage.postgres.url_env = "MORPHZ_TEST_POSTGRES_URL".into();
        config.storage.postgres.max_connections = 4;
        assert!(std::env::var("MORPHZ_TEST_POSTGRES_URL").is_ok());
        match scenario {
            "postgres-context-db" => config.storage.backend = StorageBackend::Postgres,
            "sqlite" => assert_eq!(config.storage.backend, StorageBackend::Sqlite),
            _ => panic!("unknown isolated storage scenario"),
        }
        let secrets = Arc::new(
            SecretStore::new(
                directory.path().join("secrets.json"),
                Arc::new(crate::secret_store::HostEnvFileSecretBackend::new(
                    directory.path().join("secrets.env"),
                )),
            )
            .unwrap(),
        );
        let runtime = MorphzRuntime::builder(config, Arc::new(ReplyClient))
            .secret_store(secrets)
            .build()
            .await
            .unwrap();
        match scenario {
            "postgres-context-db" => {
                assert_eq!(
                    runtime.storage_label(),
                    "postgres:env:MORPHZ_TEST_POSTGRES_URL:context_db"
                );
                assert_eq!(runtime.sqlite_database_path(), None);
                assert!(!database.exists(), "PostgreSQL must not open a SQLite file");
            }
            "sqlite" => {
                assert_eq!(
                    runtime.storage_label(),
                    format!("sqlite:{}:context_db", database.display())
                );
                assert_eq!(runtime.sqlite_database_path(), database.to_str());
                assert!(database.is_file());
            }
            _ => unreachable!(),
        }
        assert_eq!(
            AppConfig::default().storage.cognitive_store,
            crate::config::CognitiveStoreBackend::ContextDb
        );
        return;
    }

    let original_url = if scenario == "sqlite" {
        // A URL being present must not trigger a PostgreSQL connection.
        // Port zero is deliberately unusable; no external server is needed.
        "postgres://unused:unused@127.0.0.1:0/morphz_test_not_selected".to_string()
    } else {
        let Ok(url) = std::env::var("MORPHZ_TEST_POSTGRES_URL") else {
            let required = std::env::var("MORPHZ_TEST_REQUIRED_CAPABILITIES")
                .is_ok_and(|value| value.split(',').any(|item| item.trim() == "postgres"));
            assert!(
                !required,
                "managed PostgreSQL verification requires its isolated URL"
            );
            eprintln!("{test_name}: PostgreSQL capability not configured; not exercised");
            return;
        };
        url
    };
    // Prepare local resources before creating a PostgreSQL schema. A local
    // setup failure must not strand a schema, and no credential is logged.
    let directory = tempfile::tempdir().unwrap();
    let output_path = directory.path().join("child.log");
    let output = std::fs::File::create(&output_path).unwrap();
    let stdout = output.try_clone().unwrap();
    let mut command = tokio::process::Command::new(std::env::current_exe().unwrap());
    command
        .args([
            "--exact",
            test_name,
            "--include-ignored",
            "--nocapture",
            "--test-threads=1",
        ])
        .env_clear()
        .env(CHILD_ENV, test_name)
        .env("MORPHZ_TEST_REQUIRED_CAPABILITIES", "postgres")
        .env("HOME", directory.path())
        .env("USERPROFILE", directory.path())
        .env("XDG_CONFIG_HOME", directory.path().join("config"))
        .env("MORPHZ_HOME", directory.path().join("host"))
        .env("TMPDIR", directory.path())
        .env("TEMP", directory.path())
        .env("TMP", directory.path())
        .current_dir(directory.path())
        .stdin(std::process::Stdio::null())
        .stdout(stdout)
        .stderr(output)
        .kill_on_drop(true);
    for name in ["PATH", "SystemRoot", "LANG"] {
        if let Some(value) = std::env::var_os(name) {
            command.env(name, value);
        }
    }
    if scenario.starts_with("fork-wire-") || scenario.starts_with("fork-restart-") {
        command.env("MORPHZ_TEST_WIRE_CASE", scenario);
    }
    let mut owned_schema = None;
    let mut credential_urls = vec![original_url.clone()];
    let database_url: Result<String, String> = async {
        if scenario == "sqlite" {
            return Ok(original_url);
        }
        let mut scoped = reqwest::Url::parse(&original_url)
            .map_err(|error| format!("PostgreSQL URL setup failed: {error}"))?;
        let admin = sqlx::PgPool::connect(&original_url)
            .await
            .map_err(|error| format!("PostgreSQL setup connection failed: {error}"))?;
        let schema = format!(
            "builder_{}_{}",
            std::process::id(),
            chrono::Utc::now()
                .timestamp_nanos_opt()
                .unwrap()
                .unsigned_abs()
        );
        let creation = sqlx::query(&format!("CREATE SCHEMA {schema}"))
            .execute(&admin)
            .await;
        if let Err(error) = creation {
            admin.close().await;
            return Err(format!("PostgreSQL schema setup failed: {error}"));
        }
        // Register ownership immediately after CREATE succeeds. Everything
        // that follows reports through the same cleanup/redaction boundary.
        owned_schema = Some((admin, schema.clone()));
        scoped.query_pairs_mut().append_pair(
            "options",
            &format!("-csearch_path={schema} -capplication_name={schema}"),
        );
        Ok(scoped.to_string())
    }
    .await;
    let child = match database_url {
        Ok(url) => {
            credential_urls.push(url.clone());
            command
                .env("MORPHZ_TEST_POSTGRES_URL", url)
                .spawn()
                .map_err(|error| format!("isolated storage builder could not start: {error}"))
        }
        Err(error) => Err(error),
    };
    drop(command);
    let (result, child_exited, termination) = match child {
        Ok(mut child) => {
            // scaling() runs 100 sealed + 100 writable 160-frame forks with
            // audit_mind_projection and 3 rounds of 6 core/parallel benchmarks;
            // unoptimized CI debug hashing and PG WAL checkpoints can exceed 600s.
            // Keep the ordinary single-case guard unchanged.
            let seconds = if scenario == "fork-scaling" { 900 } else { 90 };
            let execution =
                tokio::time::timeout(std::time::Duration::from_secs(seconds), child.wait()).await;
            if let Ok(Ok(status)) = execution {
                (Ok(status), true, Vec::new())
            } else {
                let error = match execution {
                    Ok(Err(error)) => format!("isolated storage builder wait failed: {error}"),
                    Err(_) => "isolated storage builder timed out".to_string(),
                    Ok(Ok(_)) => unreachable!(),
                };
                let mut termination = Vec::new();
                if let Err(error) = child.start_kill() {
                    termination.push(format!("child kill request failed: {error}"));
                }
                let exited =
                    match tokio::time::timeout(std::time::Duration::from_secs(10), child.wait())
                        .await
                    {
                        Ok(Ok(status)) => {
                            termination.push(format!("child exit confirmed: {status}"));
                            true
                        }
                        Ok(Err(error)) => {
                            termination.push(format!("child reap failed: {error}"));
                            false
                        }
                        Err(_) => {
                            termination.push("child reap timed out; exit not confirmed".into());
                            false
                        }
                    };
                (Err(error), exited, termination)
            }
        }
        Err(error) => (Err(error), true, Vec::new()),
    };
    // Only a confirmed child exit permits touching this one owned schema.
    // Never drop shared public tables, even when an assertion failed.
    let cleanup = if let Some((admin, schema)) = owned_schema {
        let result = if child_exited {
            // Process exit can precede rollback on a disconnected server
            // backend. Do not take DDL locks until our own sessions drain.
            let drain = tokio::time::timeout(std::time::Duration::from_secs(10), async {
                while sqlx::query_scalar::<_, bool>(
                    "SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE application_name=$1 AND datname=current_database())"
                ).bind(&schema).fetch_one(&admin).await? {
                    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                }
                Ok::<_,sqlx::Error>(())
            }).await;
            match drain {
                Ok(Ok(())) => sqlx::query(&format!("DROP SCHEMA {schema} CASCADE"))
                    .execute(&admin)
                    .await
                    .map(|_| ())
                    .map_err(|error| error.to_string()),
                Ok(Err(error)) => Err(error.to_string()),
                Err(_) => Err(format!(
                    "retained owned schema {schema}: backend still draining"
                )),
            }
        } else {
            Err(format!(
                "retained owned schema {schema}: child exit is unconfirmed"
            ))
        };
        admin.close().await;
        result
    } else {
        Ok(())
    };
    let output = std::fs::read_to_string(output_path);
    let mut diagnostics = format!(
        "execution: {result:?}\ntermination: {termination:?}\ncleanup: {cleanup:?}\n{}",
        output
            .as_deref()
            .unwrap_or("child output could not be read")
    );
    if let Err(error) = &output {
        diagnostics.push_str(&format!("\nchild log read error: {error}"));
    }
    if !child_exited {
        let retained = directory.keep();
        diagnostics.push_str(&format!(
            "\nretained child directory because exit is unconfirmed: {}",
            retained.display()
        ));
    }
    let diagnostics = redact_storage_builder_diagnostics(diagnostics, &credential_urls);
    if scenario == "fork-scaling" {
        assert!(!diagnostics.contains("evaluation failed:"), "{diagnostics}");
    }
    if scenario == "fork-scaling" || scenario == "fork" {
        for line in diagnostics
            .lines()
            .filter(|line| line.contains("fork_scaling pg=") || line.contains("fork plan:"))
        {
            eprintln!("{line}");
        }
    }
    assert!(
        child_exited
            && result.as_ref().is_ok_and(|status| status.success())
            && output.as_deref().is_ok_and(|log| {
                log.contains("test result: ok. 1 passed; 0 failed; 0 ignored;")
            })
            && cleanup.is_ok()
            && output.is_ok(),
        "{test_name}: {diagnostics}"
    );
}

fn redact_storage_builder_diagnostics(mut diagnostics: String, urls: &[String]) -> String {
    let mut secrets = urls.to_vec();
    for value in urls {
        let Ok(url) = reqwest::Url::parse(value) else {
            continue;
        };
        secrets.push(url.to_string());
        for value in [Some(url.username()), url.password()].into_iter().flatten() {
            secrets.push(value.to_string());
            // Userinfo uses percent encoding, not query '+'-as-space rules.
            let mut decoder = url.clone();
            decoder.set_query(Some(&format!("value={}", value.replace('+', "%2B"))));
            secrets.extend(decoder.query_pairs().map(|(_, value)| value.into_owned()));
        }
        for pair in url.query().unwrap_or_default().split('&') {
            let mut decoder = url.clone();
            decoder.set_query(Some(pair));
            for (name, value) in decoder.query_pairs() {
                if matches!(
                    name.to_ascii_lowercase().as_str(),
                    "password" | "pass" | "sslpassword"
                ) {
                    secrets.push(value.into_owned());
                    if let Some((_, encoded)) = pair.split_once('=') {
                        secrets.push(encoded.to_string());
                    }
                }
            }
        }
    }
    secrets.retain(|value| !value.is_empty());
    secrets.sort_by_key(|value| std::cmp::Reverse(value.len()));
    secrets.dedup();
    for secret in secrets {
        diagnostics = diagnostics.replace(&secret, "<redacted PostgreSQL credential>");
    }
    diagnostics
}
