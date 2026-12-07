use clap::{Arg, ArgGroup, Command};
use std::path::PathBuf;
use std::process::ExitCode;

#[tokio::main]
async fn main() -> ExitCode {
    let matches = Command::new("morphz-migrate-legacy-contextdb")
        .about("Offline one-way conversion from pre-Batch-2 legacy cognitive tables to canonical ContextDB (sealed at Session IO v2)")
        .arg(
            Arg::new("sqlite")
                .long("sqlite")
                .value_name("PATH")
                .help("Path to the SQLite Runtime database"),
        )
        .arg(
            Arg::new("postgres_url_env")
                .long("postgres-url-env")
                .value_name("ENV_VAR")
                .help("Environment variable holding the PostgreSQL connection URL"),
        )
        .group(
            ArgGroup::new("target")
                .args(["sqlite", "postgres_url_env"])
                .required(true)
                .multiple(false),
        )
        .get_matches();

    let result = if let Some(path) = matches.get_one::<String>("sqlite") {
        morphz::memory::batch2_offline_migration::migrate_sqlite_legacy_to_contextdb(
            &PathBuf::from(path),
        )
        .await
    } else {
        let env_name = matches
            .get_one::<String>("postgres_url_env")
            .expect("required target group ensures one option");
        let url = match std::env::var(env_name) {
            Ok(url) if !url.trim().is_empty() => url,
            Ok(_) => {
                eprintln!("Environment variable '{env_name}' is empty");
                return ExitCode::from(2);
            }
            Err(_) => {
                eprintln!("Missing PostgreSQL URL environment variable '{env_name}'");
                return ExitCode::from(2);
            }
        };
        morphz::memory::batch2_offline_migration::migrate_postgres_legacy_to_contextdb(&url).await
    };

    match result {
        Ok(report) => match serde_json::to_string_pretty(&report) {
            Ok(json) => {
                println!("{json}");
                ExitCode::SUCCESS
            }
            Err(err) => {
                eprintln!("Failed to serialize migration report: {err}");
                ExitCode::FAILURE
            }
        },
        Err(err) => {
            eprintln!("Batch 2 offline legacy conversion failed: {err}");
            ExitCode::FAILURE
        }
    }
}
