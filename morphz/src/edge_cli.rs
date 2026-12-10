use std::path::{Path, PathBuf};

use clap::{Arg, ArgAction, ArgMatches, Command};
use tracing_subscriber::{fmt, EnvFilter};

use crate::config;
use crate::edge_app::{
    bootstrap_edge_node, build_standalone_edge_runtime, default_edge_bootstrap_receipt_path,
    default_edge_node_name, edge_node_status, init_edge_bootstrap_receipt, inspect_edge_node_lock,
    list_edge_local_leases, load_edge_bootstrap_receipt, pair_edge_node, revoke_edge_local_lease,
    rotate_edge_node_key, standalone_edge_state_dir, start_edge_node, verify_edge_credentials,
    BootstrapEdgeNodeOptions, EdgeBootstrapReceipt, PairEdgeNodeOptions, RunEdgeNodeOptions,
    RunningEdgeNode,
};
use crate::edge_node::{EdgeNodeCredentials, EdgeNodeRevoked};
use crate::permission::{ApprovalPolicy, PermissionMode, ReviewerKind, SandboxMode};

pub type AppError = Box<dyn std::error::Error + Send + Sync>;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum EdgeCliEntrypoint {
    #[default]
    StandaloneBinary,
    MorphzSubcommand,
}

impl EdgeCliEntrypoint {
    pub fn program_name(self) -> &'static str {
        match self {
            Self::StandaloneBinary => "morphz-edge",
            Self::MorphzSubcommand => "morphz edge",
        }
    }

    pub fn service_run_prefix(self) -> &'static [&'static str] {
        match self {
            Self::StandaloneBinary => &[],
            Self::MorphzSubcommand => &["edge"],
        }
    }

    pub fn service_run_args(self, receipt_path: &Path) -> Vec<String> {
        let mut args: Vec<String> = self
            .service_run_prefix()
            .iter()
            .map(|item| (*item).to_string())
            .collect();
        args.push("service-run".to_string());
        args.push("--receipt-file".to_string());
        args.push(receipt_path.to_string_lossy().into_owned());
        args
    }
}

#[derive(Debug, Clone, Default)]
pub struct EdgeCliRuntimeContext {
    pub entrypoint: EdgeCliEntrypoint,
    pub config: Option<String>,
    pub profile: Option<String>,
    pub cwd: Option<String>,
    pub log_level: Option<String>,
    pub format_json: bool,
}

pub fn edge_shared_global_args() -> Vec<Arg> {
    vec![
        Arg::new("workspace")
            .long("workspace")
            .value_name("PATH")
            .global(true)
            .help("Override the advertised and sandboxed workspace root"),
        Arg::new("credential-file")
            .long("credential-file")
            .value_name("PATH")
            .global(true)
            .help("Override the Edge device credential file"),
        Arg::new("lock-workspace")
            .long("lock-workspace")
            .action(ArgAction::SetTrue)
            .global(true)
            .help("Lock this Edge Node strictly inside its workspace regardless of Dashboard permission mode (or set MORPHZ_EDGE_LOCK_WORKSPACE=1)"),
        Arg::new("no-auto-update")
            .long("no-auto-update")
            .action(ArgAction::SetTrue)
            .global(true)
            .help("Disable background idle automatic updates for morphz-edge (or set MORPHZ_EDGE_AUTO_UPDATE=0)"),
    ]
}

pub fn edge_execution_subcommands() -> Vec<Command> {
    vec![
        Command::new("bootstrap")
            .about(
                "Pair and prepare this computer for user-level background service installation",
            )
            .arg(
                Arg::new("server-url")
                    .long("server-url")
                    .value_name("URL")
                    .required(true)
                    .help("Morphz Edge gateway base URL"),
            )
            .arg(
                Arg::new("pairing-code")
                    .long("pairing-code")
                    .value_name("CODE")
                    .required(true)
                    .help("Short-lived one-time pairing code"),
            )
            .arg(
                Arg::new("node-name")
                    .long("node-name")
                    .value_name("NAME")
                    .help("Human-readable Edge Node name"),
            )
            .arg(
                Arg::new("target-name")
                    .long("target-name")
                    .value_name("NAME")
                    .help("Published Execution Target display name"),
            )
            .arg(
                Arg::new("workers")
                    .long("workers")
                    .value_name("COUNT")
                    .value_parser(clap::value_parser!(usize))
                    .help("Concurrent local worker count"),
            )
            .arg(
                Arg::new("receipt-file")
                    .long("receipt-file")
                    .value_name("PATH")
                    .help("Path to write the Edge bootstrap receipt"),
            )
            .arg(
                Arg::new("full-access")
                    .long("full-access")
                    .action(ArgAction::SetTrue)
                    .help("Explicitly allow execution outside the workspace sandbox"),
            )
            .arg(
                Arg::new("re-pair")
                    .long("re-pair")
                    .action(ArgAction::SetTrue)
                    .help("Replace existing local Edge credentials and bootstrap receipt"),
            )
            .arg(
                Arg::new("json")
                    .long("json")
                    .action(ArgAction::SetTrue)
                    .help("Print JSON output"),
            ),
        Command::new("pair")
            .about("Pair this execution node with a Morphz Server")
            .arg(
                Arg::new("server-url")
                    .long("server-url")
                    .value_name("URL")
                    .required(true)
                    .help("Morphz Edge gateway base URL"),
            )
            .arg(
                Arg::new("pairing-code")
                    .long("pairing-code")
                    .value_name("CODE")
                    .required(true)
                    .help("Short-lived one-time pairing code"),
            )
            .arg(
                Arg::new("node-id")
                    .long("node-id")
                    .value_name("ID")
                    .help("Optional stable Edge Node ID"),
            )
            .arg(
                Arg::new("node-name")
                    .long("node-name")
                    .value_name("NAME")
                    .help("Human-readable Edge Node name"),
            )
            .arg(
                Arg::new("force")
                    .long("force")
                    .action(ArgAction::SetTrue)
                    .help("Overwrite existing local Edge credentials if present"),
            ),
        Command::new("run")
            .about("Run the outbound Execution Target worker")
            .arg(
                Arg::new("target-id")
                    .long("target-id")
                    .value_name("ID")
                    .help("Published Execution Target ID"),
            )
            .arg(
                Arg::new("target-name")
                    .long("target-name")
                    .value_name("NAME")
                    .help("Published Execution Target display name"),
            )
            .arg(
                Arg::new("workers")
                    .long("workers")
                    .value_name("COUNT")
                    .value_parser(clap::value_parser!(usize))
                    .help("Concurrent local worker count"),
            )
            .arg(
                Arg::new("owner")
                    .long("owner")
                    .value_name("OWNER")
                    .value_parser(["cli", "desktop", "service"])
                    .default_value("cli")
                    .help("Runtime lock owner identity"),
            ),
        Command::new("service-run")
            .about("Run from a verified bootstrap receipt (for user-level service managers)")
            .hide(true)
            .arg(
                Arg::new("receipt-file")
                    .long("receipt-file")
                    .value_name("PATH")
                    .help("Path to the Edge bootstrap receipt"),
            ),
        Command::new("status").about("Show the paired Edge Node identity"),
        Command::new("lock-status")
            .about("Inspect the local Edge Node runtime lock")
            .arg(
                Arg::new("json")
                    .long("json")
                    .action(ArgAction::SetTrue)
                    .help("Print JSON output"),
            ),
        Command::new("rotate-key").about("Rotate the Edge device identity key"),
        Command::new("local-leases")
            .about("List Provider-local capability leases")
            .arg(
                Arg::new("json")
                    .long("json")
                    .action(ArgAction::SetTrue)
                    .help("Print JSON output"),
            ),
        Command::new("verify-credentials")
            .about("Verify local Edge Node credentials against the cloud gateway")
            .arg(
                Arg::new("expected-server-url")
                    .long("expected-server-url")
                    .value_name("URL")
                    .help("Expected Edge gateway URL to validate against"),
            )
            .arg(
                Arg::new("migrate-url")
                    .long("migrate-url")
                    .action(ArgAction::SetTrue)
                    .help("Automatically migrate legacy cloud.morphz.ai URLs to morphz.cloud"),
            )
            .arg(
                Arg::new("json")
                    .long("json")
                    .action(ArgAction::SetTrue)
                    .help("Print JSON output"),
            ),
        Command::new("service")
            .about("Manage the user-level morphz-edge background service")
            .subcommand_required(true)
            .subcommand(
                Command::new("init-receipt")
                    .about("Create or update a bootstrap receipt from existing credentials")
                    .arg(
                        Arg::new("receipt-file")
                            .long("receipt-file")
                            .value_name("PATH")
                            .help("Path to write the Edge bootstrap receipt"),
                    )
                    .arg(
                        Arg::new("target-name")
                            .long("target-name")
                            .value_name("NAME")
                            .help("Published Execution Target display name"),
                    )
                    .arg(
                        Arg::new("workers")
                            .long("workers")
                            .value_name("COUNT")
                            .value_parser(clap::value_parser!(usize))
                            .help("Concurrent local worker count"),
                    )
                    .arg(
                        Arg::new("full-access")
                            .long("full-access")
                            .action(ArgAction::SetTrue)
                            .help("Explicitly allow execution outside the workspace sandbox"),
                    ),
            )
            .subcommand(
                Command::new("install")
                    .about("Install and start the background service")
                    .arg(
                        Arg::new("receipt-file")
                            .long("receipt-file")
                            .value_name("PATH")
                            .help("Path to the Edge bootstrap receipt"),
                    ),
            )
            .subcommand(Command::new("start").about("Start the background service"))
            .subcommand(Command::new("stop").about("Stop the background service"))
            .subcommand(Command::new("restart").about("Restart the background service"))
            .subcommand(
                Command::new("status")
                    .about("Show background service and node runtime status")
                    .arg(
                        Arg::new("online")
                            .long("online")
                            .action(ArgAction::SetTrue)
                            .help("Check live connectivity against the cloud gateway"),
                    )
                    .arg(
                        Arg::new("json")
                            .long("json")
                            .action(ArgAction::SetTrue)
                            .help("Print JSON output"),
                    ),
            )
            .subcommand(
                Command::new("uninstall")
                    .about("Stop and remove the background service definition"),
            ),
        Command::new("revoke-local-lease")
            .about("Revoke one Provider-local capability lease")
            .arg(
                Arg::new("lease-id")
                    .value_name("LEASE_ID")
                    .required(true)
                    .help("Provider-local capability lease ID"),
            ),
        Command::new("update")
            .about("Check for and install published morphz-edge updates")
            .arg(
                Arg::new("server-url")
                    .long("server-url")
                    .value_name("URL")
                    .help("Morphz Edge gateway base URL (defaults to saved credentials)"),
            )
            .arg(
                Arg::new("check")
                    .long("check")
                    .action(ArgAction::SetTrue)
                    .help("Only check whether a newer binary is available"),
            )
            .arg(
                Arg::new("json")
                    .long("json")
                    .action(ArgAction::SetTrue)
                    .help("Print JSON output"),
            ),
    ]
}

pub fn standalone_edge_command() -> Command {
    Command::new("morphz-edge")
        .about("Morphz execution-only Edge Node")
        .version(crate::build_info::VERSION)
        .help_expected(true)
        .arg_required_else_help(false)
        .arg(
            Arg::new("config")
                .long("config")
                .alias("config-file")
                .value_name("PATH")
                .global(true)
                .help("Use an explicit Morphz policy configuration file"),
        )
        .arg(
            Arg::new("profile")
                .long("profile")
                .value_name("NAME")
                .global(true)
                .help("Use a named Morphz configuration profile"),
        )
        .arg(
            Arg::new("cwd")
                .long("cwd")
                .value_name("PATH")
                .global(true)
                .help("Set the Execution Target workspace before loading project policy"),
        )
        .arg(
            Arg::new("log-level")
                .long("log-level")
                .value_name("FILTER")
                .global(true)
                .help("Set the tracing filter"),
        )
        .arg(
            Arg::new("format")
                .long("format")
                .value_name("FORMAT")
                .global(true)
                .value_parser(["human", "json"])
                .help("Select output format"),
        )
        .args(edge_shared_global_args())
        .subcommands(edge_execution_subcommands())
}

pub async fn run_standalone_main() -> Result<(), AppError> {
    if let Some(path) = config::host_env_path() {
        if let Err(error) = config::load_env(&path.to_string_lossy()) {
            if error.kind() != std::io::ErrorKind::NotFound {
                return Err(error.into());
            }
        }
    }
    let matches = standalone_edge_command().get_matches();
    let ctx = EdgeCliRuntimeContext {
        entrypoint: EdgeCliEntrypoint::StandaloneBinary,
        config: matches.get_one::<String>("config").cloned(),
        profile: matches.get_one::<String>("profile").cloned(),
        cwd: matches.get_one::<String>("cwd").cloned(),
        log_level: matches.get_one::<String>("log-level").cloned(),
        format_json: matches
            .get_one::<String>("format")
            .is_some_and(|value| value == "json"),
    };
    run_edge_matches(&matches, ctx).await
}

fn resolve_string_opt<'a>(
    primary: Option<&'a str>,
    matches: &'a ArgMatches,
    ids: &[&str],
) -> Option<&'a str> {
    if primary.is_some() {
        return primary;
    }
    for id in ids {
        if let Ok(Some(value)) = matches.try_get_one::<String>(id) {
            return Some(value.as_str());
        }
    }
    None
}

fn json_output_requested(matches: &ArgMatches, subcommand: &str, ctx: &EdgeCliRuntimeContext) -> bool {
    if ctx.format_json {
        return true;
    }
    if matches
        .try_get_one::<String>("format")
        .ok()
        .flatten()
        .is_some_and(|value| value == "json")
    {
        return true;
    }
    matches
        .subcommand_matches(subcommand)
        .and_then(|child| child.try_get_one::<bool>("json").ok().flatten().copied())
        .unwrap_or(false)
}

pub async fn run_edge_matches(
    matches: &ArgMatches,
    ctx: EdgeCliRuntimeContext,
) -> Result<(), AppError> {
    if let Some(cwd) = resolve_string_opt(ctx.cwd.as_deref(), matches, &["cwd"]) {
        std::env::set_current_dir(cwd)?;
    }
    let log_level = resolve_string_opt(ctx.log_level.as_deref(), matches, &["log-level"]);
    init_logging(log_level)?;

    let command = matches.subcommand_name().unwrap_or("status");
    let service_receipt = if command == "service-run" {
        let child = matches
            .subcommand_matches("service-run")
            .expect("Clap validated the selected subcommand");
        let path = child
            .get_one::<String>("receipt-file")
            .map(PathBuf::from)
            .map(Ok)
            .unwrap_or_else(default_edge_bootstrap_receipt_path)?;
        Some((path.clone(), load_edge_bootstrap_receipt(&path)?))
    } else {
        None
    };

    let credential_path = matches
        .try_get_one::<String>("credential-file")
        .ok()
        .flatten()
        .map(PathBuf::from)
        .or_else(|| {
            service_receipt
                .as_ref()
                .map(|(_, receipt)| receipt.credential_path.clone())
        })
        .map(Ok)
        .unwrap_or_else(EdgeNodeCredentials::default_path)?;

    if command == "status" {
        print_status(&credential_path)?;
        return Ok(());
    }
    if command == "lock-status" {
        print_lock_status(matches, &credential_path, &ctx)?;
        return Ok(());
    }
    if command == "local-leases" {
        print_local_leases(matches, &credential_path, &ctx)?;
        return Ok(());
    }
    if command == "verify-credentials" {
        let child = matches
            .subcommand_matches("verify-credentials")
            .expect("Clap validated the selected subcommand");
        let expected = child
            .get_one::<String>("expected-server-url")
            .map(String::as_str);
        let migrate_url = child.get_flag("migrate-url");
        let json = json_output_requested(matches, "verify-credentials", &ctx);
        let result = verify_edge_credentials(&credential_path, expected, migrate_url).await?;
        if json {
            println!("{}", serde_json::to_string_pretty(&result)?);
        } else {
            println!(
                "Credentials status: {}{}",
                result.status,
                result
                    .node_id
                    .as_deref()
                    .map(|id| format!(" ({id})"))
                    .unwrap_or_default()
            );
            if let Some(detail) = result.detail {
                println!("{detail}");
            }
        }
        return Ok(());
    }
    if command == "service" {
        let child = matches
            .subcommand_matches("service")
            .expect("Clap validated the selected subcommand");
        handle_service_command(matches, child, &credential_path, &ctx).await?;
        return Ok(());
    }
    if command == "revoke-local-lease" {
        let child = matches
            .subcommand_matches("revoke-local-lease")
            .expect("Clap validated the selected subcommand");
        let lease_id = child
            .get_one::<String>("lease-id")
            .expect("Clap requires lease-id");
        if !revoke_edge_local_lease(&credential_path, lease_id)? {
            return Err(
                format!("Provider-local Capability Lease '{lease_id}' does not exist").into(),
            );
        }
        println!("Revoked Provider-local Capability Lease: {lease_id}");
        return Ok(());
    }
    if command == "update" {
        let child = matches
            .subcommand_matches("update")
            .expect("Clap validated the selected subcommand");
        let check_only = child.get_flag("check");
        let json = json_output_requested(matches, "update", &ctx);
        let server_url = child
            .get_one::<String>("server-url")
            .cloned()
            .or_else(|| {
                EdgeNodeCredentials::load(&credential_path)
                    .ok()
                    .map(|creds| creds.server_url)
            })
            .unwrap_or_else(|| crate::edge_update::DEFAULT_EDGE_SERVER_URL.to_string());
        let exe_path = morphz_edge_executable()?;
        let state_dir = standalone_edge_state_dir()?;
        let mut report = crate::edge_update::check_or_apply_manual_edge_update(
            &exe_path,
            &server_url,
            &state_dir,
            check_only,
            true,
        )
        .await?;
        if report.updated && crate::edge_update::is_standalone_edge_executable(&exe_path) {
            if let Ok(lock_status) = inspect_edge_node_lock(&credential_path) {
                if lock_status.running
                    && lock_status
                        .holder
                        .as_ref()
                        .is_some_and(|holder| holder.owner == "service")
                {
                    match service_restart(ctx.entrypoint) {
                        Ok(()) => report.service_restarted = Some(true),
                        Err(error) => {
                            eprintln!("Updated binary, but failed to restart service: {error}");
                            report.service_restarted = Some(false);
                        }
                    }
                }
            }
        }
        if json {
            println!("{}", serde_json::to_string_pretty(&report)?);
        } else {
            match report.status.as_str() {
                "up_to_date" => println!(
                    "morphz-edge ({}) is already up to date ({})",
                    report.target,
                    &report.current_sha256[..12]
                ),
                "update_available" => println!(
                    "morphz-edge ({}) update available: {} -> {}",
                    report.target,
                    &report.current_sha256[..12],
                    &report.remote_sha256[..12]
                ),
                "updated" => println!(
                    "Updated morphz-edge ({}) at {}: {} -> {}",
                    report.target,
                    report.executable,
                    &report.current_sha256[..12],
                    &report.remote_sha256[..12]
                ),
                other => println!("morphz-edge update status: {other}"),
            }
        }
        return Ok(());
    }

    let cwd = matches
        .try_get_one::<String>("workspace")
        .ok()
        .flatten()
        .map(PathBuf::from)
        .or_else(|| {
            service_receipt
                .as_ref()
                .map(|(_, receipt)| receipt.workspace.clone())
        })
        .unwrap_or(std::env::current_dir()?);
    let cwd = if command == "bootstrap" || command == "service-run" {
        let canonical = std::fs::canonicalize(&cwd).map_err(|error| {
            format!(
                "Edge workspace '{}' is not accessible: {error}",
                cwd.display()
            )
        })?;
        if !canonical.is_dir() {
            return Err(format!(
                "Edge workspace '{}' is not a directory",
                canonical.display()
            )
            .into());
        }
        canonical
    } else {
        cwd
    };
    let explicit_config =
        resolve_string_opt(ctx.config.as_deref(), matches, &["config", "config-file"])
            .map(PathBuf::from);
    let profile = resolve_string_opt(ctx.profile.as_deref(), matches, &["profile"]);
    let resolved = config::resolve_config(&cwd, explicit_config.as_deref(), profile)?;
    let workspace_is_default =
        resolved.source_for("permissions.workspace_root") == "built-in-default";
    let protected_paths = resolved
        .loaded_paths()
        .map(Path::to_path_buf)
        .collect::<Vec<_>>();
    let mut source_config = resolved.config;
    let explicit_workspace = matches
        .try_get_one::<String>("workspace")
        .ok()
        .flatten()
        .map(String::as_str);
    let persistent_workspace =
        if command == "run" && workspace_is_default && explicit_workspace.is_none() {
            Some(config::ensure_morphz_workspace_dir()?)
        } else {
            None
        };
    let lock_workspace = lock_workspace_requested(matches)
        || service_receipt
            .as_ref()
            .is_some_and(|(_, receipt)| receipt.lock_workspace);
    if command == "bootstrap" || command == "service-run" {
        source_config.permissions.workspace_root = cwd.to_string_lossy().into_owned();
        let full_access = !lock_workspace
            && if command == "bootstrap" {
                matches
                    .subcommand_matches("bootstrap")
                    .is_some_and(|child| child.get_flag("full-access"))
            } else {
                service_receipt
                    .as_ref()
                    .is_some_and(|(_, receipt)| receipt.full_access)
            };
        apply_service_permission_mode(&mut source_config, full_access, lock_workspace);
    } else {
        apply_edge_workspace_policy(
            command,
            explicit_workspace,
            workspace_is_default,
            persistent_workspace.as_deref(),
            &mut source_config,
        );
        if lock_workspace {
            apply_service_permission_mode(&mut source_config, false, true);
        }
    }
    if !source_config
        .permissions
        .protected_paths
        .contains(&credential_path.to_string_lossy().into_owned())
    {
        source_config
            .permissions
            .protected_paths
            .push(credential_path.to_string_lossy().into_owned());
    }
    let (runtime, edge_config) =
        build_standalone_edge_runtime(&source_config, protected_paths).await?;

    match command {
        "bootstrap" => {
            let child = matches
                .subcommand_matches("bootstrap")
                .expect("Clap validated the selected subcommand");
            let workspace = matches
                .try_get_one::<String>("workspace")
                .ok()
                .flatten()
                .map(PathBuf::from)
                .ok_or_else(|| format!("{} bootstrap requires --workspace", ctx.entrypoint.program_name()))?;
            let receipt_path = child
                .get_one::<String>("receipt-file")
                .map(PathBuf::from)
                .map(Ok)
                .unwrap_or_else(default_edge_bootstrap_receipt_path)?;
            let requested_workers = child
                .get_one::<usize>("workers")
                .copied()
                .unwrap_or(edge_config.edge_execution.max_in_flight_per_node);
            let workers = requested_workers
                .clamp(1, edge_config.edge_execution.max_in_flight_per_node.max(1));
            let full_access = !lock_workspace && child.get_flag("full-access");
            if full_access {
                eprintln!(
                    "WARNING: --full-access disables the workspace sandbox for this Edge Node"
                );
            }
            let node_name = child
                .get_one::<String>("node-name")
                .cloned()
                .unwrap_or_else(default_edge_node_name);
            let target_name = child.get_one::<String>("target-name").cloned();
            let receipt = bootstrap_edge_node(
                &runtime,
                BootstrapEdgeNodeOptions {
                    server_url: required(child, "server-url").to_string(),
                    pairing_code: required(child, "pairing-code").to_string(),
                    node_name,
                    target_name,
                    workspace,
                    workers,
                    full_access,
                    lock_workspace,
                    auto_update: !matches.get_flag("no-auto-update")
                        && crate::edge_update::env_auto_update_override()
                            != Some(crate::edge_update::AutoUpdateEnvOverride::Disabled),
                    re_pair: child.get_flag("re-pair"),
                    credential_path,
                    receipt_path,
                },
            )
            .await?;
            print_bootstrap_receipt(
                &receipt,
                json_output_requested(matches, "bootstrap", &ctx),
            )?;
        }
        "pair" => {
            let child = matches
                .subcommand_matches("pair")
                .expect("Clap validated the selected subcommand");
            let paired = pair_edge_node(
                &runtime,
                PairEdgeNodeOptions {
                    server_url: required(child, "server-url").to_string(),
                    pairing_code: required(child, "pairing-code").to_string(),
                    node_id: child.get_one::<String>("node-id").cloned(),
                    node_name: child
                        .get_one::<String>("node-name")
                        .cloned()
                        .unwrap_or_else(default_edge_node_name),
                    credential_path,
                    force: child.get_flag("force"),
                },
            )
            .await?;
            println!(
                "Paired Edge Node '{}' ({})\nCredentials: {}",
                paired.node.name,
                paired.node.id,
                paired.credential_path.display()
            );
        }
        "run" => {
            let child = matches
                .subcommand_matches("run")
                .expect("Clap validated the selected subcommand");
            let disable_auto_update = matches.get_flag("no-auto-update")
                || crate::edge_update::env_auto_update_override()
                    == Some(crate::edge_update::AutoUpdateEnvOverride::Disabled);
            let running = start_edge_node(
                runtime,
                &edge_config,
                RunEdgeNodeOptions {
                    credential_path,
                    target_id: child.get_one::<String>("target-id").cloned(),
                    target_name: child.get_one::<String>("target-name").cloned(),
                    workers: child.get_one::<usize>("workers").copied(),
                    lock_workspace,
                    disable_auto_update,
                    owner: child.get_one::<String>("owner").cloned(),
                },
            )
            .await?;
            println!(
                "Morphz Edge {} is online; target={} workers={} (Ctrl+C to stop)",
                running.node_id, running.target_id, running.worker_count
            );
            run_until_signal_or_exit(running, false).await?;
        }
        "service-run" => {
            let (_, receipt) = service_receipt.expect("service-run loaded its receipt");
            let disable_auto_update = !receipt.auto_update
                || matches.get_flag("no-auto-update")
                || crate::edge_update::env_auto_update_override()
                    == Some(crate::edge_update::AutoUpdateEnvOverride::Disabled);
            let running = start_edge_node(
                runtime,
                &edge_config,
                RunEdgeNodeOptions {
                    credential_path,
                    target_id: None,
                    target_name: resolve_service_run_target_name(&receipt),
                    workers: Some(receipt.workers),
                    lock_workspace,
                    disable_auto_update,
                    owner: Some("service".to_string()),
                },
            )
            .await?;
            println!(
                "Morphz Edge {} is online; target={} workers={}",
                running.node_id, running.target_id, running.worker_count
            );
            run_until_signal_or_exit(running, true).await?;
        }
        "rotate-key" => {
            let status = rotate_edge_node_key(&runtime, &credential_path).await?;
            println!(
                "Rotated Edge Node device key: {}\nCredentials: {}",
                status.node_id,
                status.credential_path.display()
            );
        }
        other => {
            return Err(format!(
                "Unrecognized {} execution command: {other}",
                ctx.entrypoint.program_name()
            )
            .into());
        }
    }
    Ok(())
}

fn apply_edge_workspace_policy(
    command: &str,
    explicit_workspace: Option<&str>,
    workspace_is_default: bool,
    persistent_workspace: Option<&Path>,
    config: &mut config::AppConfig,
) {
    if let Some(workspace) = explicit_workspace {
        config.permissions.workspace_root = workspace.to_string();
    } else if command == "run" && workspace_is_default {
        if let Some(workspace) = persistent_workspace {
            config.permissions.workspace_root = workspace.to_string_lossy().into_owned();
        }
    }
}

fn apply_service_permission_mode(
    config: &mut config::AppConfig,
    full_access: bool,
    lock_workspace: bool,
) {
    if lock_workspace {
        config.permissions.mode = PermissionMode::Custom;
        config.permissions.sandbox_mode = SandboxMode::WorkspaceWrite;
        config.permissions.approval_policy = ApprovalPolicy::Never;
        config.permissions.reviewer = ReviewerKind::Deny;
        config.permissions.network = false;
        config.permissions.read_only_outside_workspace = false;
    } else if full_access {
        config.permissions.mode = PermissionMode::FullAccess;
        config.permissions.sandbox_mode = SandboxMode::DangerFullAccess;
        config.permissions.approval_policy = ApprovalPolicy::Never;
        config.permissions.reviewer = ReviewerKind::Deny;
    } else {
        config.permissions.mode = PermissionMode::RequestApproval;
        config.permissions.sandbox_mode = SandboxMode::WorkspaceWrite;
        config.permissions.approval_policy = ApprovalPolicy::OnRequest;
        config.permissions.reviewer = ReviewerKind::User;
    }
}

fn resolve_service_run_target_name_with_env(
    receipt: &EdgeBootstrapReceipt,
    sandbox_node_name: Option<&str>,
) -> Option<String> {
    if let Some(target_name) = receipt
        .target_name
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        return Some(target_name.to_string());
    }
    if let Some(sandbox_name) = sandbox_node_name
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        return Some(sandbox_name.to_string());
    }
    None
}

fn resolve_service_run_target_name(receipt: &EdgeBootstrapReceipt) -> Option<String> {
    let sandbox_node_name = std::env::var("MORPHZ_SANDBOX_NODE_NAME").ok();
    resolve_service_run_target_name_with_env(receipt, sandbox_node_name.as_deref())
}

fn print_bootstrap_receipt(receipt: &EdgeBootstrapReceipt, json: bool) -> Result<(), AppError> {
    if json {
        println!("{}", serde_json::to_string_pretty(receipt)?);
    } else {
        println!(
            "Paired Edge Node '{}'\nWorkspace: {}\nCredentials: {}",
            receipt.node_id,
            receipt.workspace.display(),
            receipt.credential_path.display()
        );
    }
    Ok(())
}

async fn run_until_signal_or_exit(
    mut running: RunningEdgeNode,
    is_service: bool,
) -> Result<(), AppError> {
    let outcome = tokio::select! {
        res = wait_for_shutdown_signal() => {
            res?;
            running.shutdown().await?;
            return Ok(());
        }
        res = running.wait_until_stopped() => res,
    };
    let restart_exe = running.take_pending_exec_restart();
    drop(running);
    match outcome {
        Ok(()) => {
            if let Some(exe_path) = restart_exe {
                tracing::info!(
                    executable = %exe_path.display(),
                    event_code = "edge.auto_update.exec_replace",
                    "Replacing running morphz-edge process with newly updated binary"
                );
                crate::edge_update::exec_replace_current_process(&exe_path)?;
            }
            Ok(())
        }
        Err(error) => {
            if is_service && error.downcast_ref::<EdgeNodeRevoked>().is_some() {
                return Ok(());
            }
            Err(error)
        }
    }
}

async fn wait_for_shutdown_signal() -> Result<(), AppError> {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        let mut sigterm = signal(SignalKind::terminate())?;
        tokio::select! {
            res = tokio::signal::ctrl_c() => { res?; }
            _ = sigterm.recv() => {}
        }
        Ok(())
    }
    #[cfg(not(unix))]
    {
        tokio::signal::ctrl_c().await?;
        Ok(())
    }
}

fn print_lock_status(
    matches: &ArgMatches,
    credential_path: &Path,
    ctx: &EdgeCliRuntimeContext,
) -> Result<(), AppError> {
    let status = inspect_edge_node_lock(credential_path)?;
    let json = json_output_requested(matches, "lock-status", ctx);
    if json {
        println!("{}", serde_json::to_string_pretty(&status)?);
    } else if !status.paired {
        println!("Edge Node: not paired");
    } else if let Some(holder) = status.holder {
        println!(
            "Edge Node: {} (running)\nOwner: {}\nPID: {}\nWorkspace: {}",
            holder.node_id, holder.owner, holder.pid, holder.workspace_root
        );
    } else {
        println!(
            "Edge Node: {} (stopped)",
            status.node_id.as_deref().unwrap_or("unknown")
        );
    }
    Ok(())
}

fn print_status(credential_path: &Path) -> Result<(), AppError> {
    let status = edge_node_status(credential_path)?;
    println!(
        "Edge Node: {}\nGateway: {}\nCredentials: {}",
        status.node_id,
        status.server_url,
        status.credential_path.display()
    );
    Ok(())
}

fn print_local_leases(
    matches: &ArgMatches,
    credential_path: &Path,
    ctx: &EdgeCliRuntimeContext,
) -> Result<(), AppError> {
    let leases = list_edge_local_leases(credential_path)?;
    let json = json_output_requested(matches, "local-leases", ctx);
    if json {
        println!("{}", serde_json::to_string_pretty(&leases)?);
    } else if leases.is_empty() {
        println!("No Provider-local Capability Leases.");
    } else {
        for lease in leases {
            println!(
                "{}\t{}\t{}\t{}\t{}",
                lease.id,
                lease.target_id,
                lease.thread_id,
                lease.capability,
                if lease.revoked_at.is_some() {
                    "revoked"
                } else {
                    "active"
                }
            );
        }
    }
    Ok(())
}

fn lock_workspace_requested(matches: &ArgMatches) -> bool {
    if matches
        .try_get_one::<bool>("lock-workspace")
        .ok()
        .flatten()
        .copied()
        .unwrap_or(false)
    {
        return true;
    }
    std::env::var("MORPHZ_EDGE_LOCK_WORKSPACE")
        .ok()
        .is_some_and(|raw| {
            matches!(
                raw.trim().to_ascii_lowercase().as_str(),
                "1" | "true" | "yes" | "on"
            )
        })
}

async fn handle_service_command(
    root_matches: &ArgMatches,
    service_matches: &ArgMatches,
    credential_path: &Path,
    ctx: &EdgeCliRuntimeContext,
) -> Result<(), AppError> {
    let sub = service_matches
        .subcommand_name()
        .ok_or("missing service subcommand")?;
    let child = service_matches
        .subcommand_matches(sub)
        .expect("Clap validated service subcommand");
    let entrypoint = ctx.entrypoint;
    match sub {
        "init-receipt" => {
            let receipt_path = child
                .get_one::<String>("receipt-file")
                .map(PathBuf::from)
                .map(Ok)
                .unwrap_or_else(default_edge_bootstrap_receipt_path)?;
            let workspace = match root_matches
                .try_get_one::<String>("workspace")
                .ok()
                .flatten()
            {
                Some(path) => PathBuf::from(path),
                None => config::ensure_morphz_workspace_dir()?,
            };
            let workers = child.get_one::<usize>("workers").copied().unwrap_or(2);
            let full_access = child.get_flag("full-access");
            let lock_workspace = lock_workspace_requested(root_matches);
            let auto_update = !root_matches.get_flag("no-auto-update")
                && crate::edge_update::env_auto_update_override()
                    != Some(crate::edge_update::AutoUpdateEnvOverride::Disabled);
            let receipt = init_edge_bootstrap_receipt(
                credential_path,
                &receipt_path,
                &workspace,
                child.get_one::<String>("target-name").cloned(),
                workers,
                full_access && !lock_workspace,
                lock_workspace,
                auto_update,
            )?;
            println!("Initialized Edge receipt: {}", receipt_path.display());
            println!("Node: {}", receipt.node_id);
        }
        "install" => {
            let receipt_path = child
                .get_one::<String>("receipt-file")
                .map(PathBuf::from)
                .map(Ok)
                .unwrap_or_else(default_edge_bootstrap_receipt_path)?;
            let _ = load_edge_bootstrap_receipt(&receipt_path)?;
            let _ = EdgeNodeCredentials::load(credential_path)?;
            service_install(&receipt_path, entrypoint)?;
        }
        "start" => service_start(entrypoint)?,
        "stop" => service_stop()?,
        "restart" => service_restart(entrypoint)?,
        "uninstall" => service_uninstall()?,
        "status" => {
            let online = child.get_flag("online");
            let json = child.get_flag("json")
                || ctx.format_json
                || root_matches
                    .try_get_one::<String>("format")
                    .ok()
                    .flatten()
                    .is_some_and(|value| value == "json");
            service_print_status(credential_path, online, json).await?;
        }
        _ => unreachable!("Clap accepts only declared service subcommands"),
    }
    Ok(())
}

fn morphz_edge_executable() -> Result<PathBuf, AppError> {
    let exe = std::env::current_exe()?;
    Ok(std::fs::canonicalize(&exe).unwrap_or(exe))
}

fn service_pid_file() -> Result<PathBuf, AppError> {
    Ok(standalone_edge_state_dir()?.join("service.pid"))
}

fn service_logs() -> Result<(PathBuf, PathBuf), AppError> {
    let state_dir = standalone_edge_state_dir()?;
    std::fs::create_dir_all(&state_dir)?;
    Ok((
        state_dir.join("service.out.log"),
        state_dir.join("service.err.log"),
    ))
}

#[cfg(any(target_os = "macos", test))]
const MACOS_LAUNCH_AGENT_LABEL: &str = "ai.morphz.edge";

#[cfg(target_os = "macos")]
fn macos_launch_agent_plist_path() -> Result<PathBuf, AppError> {
    let home = std::env::var_os("HOME")
        .map(PathBuf::from)
        .ok_or("HOME is not set; cannot locate ~/Library/LaunchAgents")?;
    Ok(home
        .join("Library")
        .join("LaunchAgents")
        .join(format!("{MACOS_LAUNCH_AGENT_LABEL}.plist")))
}

#[cfg(any(target_os = "macos", test))]
fn xml_escape(raw: &str) -> String {
    raw.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

#[cfg(target_os = "macos")]
fn current_unix_uid() -> Result<String, AppError> {
    let out = std::process::Command::new("id").arg("-u").output()?;
    if !out.status.success() {
        return Err("failed to resolve current user id via 'id -u'".into());
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

#[cfg(any(target_os = "macos", test))]
fn render_macos_launch_agent_plist(
    exe: &Path,
    entrypoint: EdgeCliEntrypoint,
    receipt_path: &Path,
    out_log: &Path,
    err_log: &Path,
) -> String {
    let mut env_entries = String::new();
    for key in ["PATH", "MORPHZ_EDGE_STATE_DIR", "MORPHZ_HOME"] {
        if let Ok(val) = std::env::var(key) {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                env_entries.push_str(&format!(
                    "    <key>{key}</key>\n    <string>{}</string>\n",
                    xml_escape(trimmed)
                ));
            }
        }
    }
    let env_block = if env_entries.is_empty() {
        String::new()
    } else {
        format!(
            "  <key>EnvironmentVariables</key>\n  <dict>\n{env_entries}  </dict>\n"
        )
    };
    let mut program_args = format!("    <string>{}</string>\n", xml_escape(&exe.to_string_lossy()));
    for arg in entrypoint.service_run_args(receipt_path) {
        program_args.push_str(&format!("    <string>{}</string>\n", xml_escape(&arg)));
    }
    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n\
<plist version=\"1.0\">\n\
<dict>\n\
  <key>Label</key>\n\
  <string>{label}</string>\n\
  <key>ProgramArguments</key>\n\
  <array>\n\
{program_args}  </array>\n\
  <key>RunAtLoad</key>\n\
  <true/>\n\
  <key>KeepAlive</key>\n\
  <dict>\n\
    <key>SuccessfulExit</key>\n\
    <false/>\n\
  </dict>\n\
  <key>ThrottleInterval</key>\n\
  <integer>10</integer>\n\
  <key>StandardOutPath</key>\n\
  <string>{out_log}</string>\n\
  <key>StandardErrorPath</key>\n\
  <string>{err_log}</string>\n\
{env_block}</dict>\n\
</plist>\n",
        label = MACOS_LAUNCH_AGENT_LABEL,
        program_args = program_args,
        out_log = xml_escape(&out_log.to_string_lossy()),
        err_log = xml_escape(&err_log.to_string_lossy()),
        env_block = env_block,
    )
}

#[cfg(target_os = "linux")]
fn linux_systemd_unit_path() -> Result<PathBuf, AppError> {
    let config_dir = std::env::var_os("XDG_CONFIG_HOME")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".config")))
        .ok_or("cannot locate user systemd config directory")?;
    Ok(config_dir
        .join("systemd")
        .join("user")
        .join("morphz-edge.service"))
}

#[cfg(target_os = "linux")]
fn systemd_user_available() -> bool {
    std::process::Command::new("systemctl")
        .args(["--user", "show-environment"])
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .is_ok_and(|status| status.success())
}

#[cfg(any(target_os = "linux", test))]
fn systemd_quote_str(raw: &str) -> Result<String, AppError> {
    if raw.contains('\n') || raw.contains('\r') || raw.contains('\0') {
        return Err("systemd value contains illegal newline or null character".into());
    }
    let escaped = raw.replace('\\', "\\\\").replace('"', "\\\"");
    Ok(format!("\"{escaped}\""))
}

#[cfg(any(target_os = "linux", test))]
fn systemd_quote_arg(value: &Path) -> Result<String, AppError> {
    systemd_quote_str(&value.to_string_lossy())
}

#[cfg(any(target_os = "linux", test))]
fn render_linux_systemd_unit(
    exe: &Path,
    entrypoint: EdgeCliEntrypoint,
    receipt_path: &Path,
) -> Result<String, AppError> {
    let mut env_lines = String::new();
    for key in ["MORPHZ_EDGE_STATE_DIR", "MORPHZ_HOME"] {
        if let Ok(value) = std::env::var(key) {
            let trimmed = value.trim();
            if !trimmed.is_empty() {
                let assignment = format!("{key}={trimmed}");
                env_lines.push_str(&format!("Environment={}\n", systemd_quote_str(&assignment)?));
            }
        }
    }
    let mut exec_parts = vec![systemd_quote_arg(exe)?];
    for arg in entrypoint.service_run_args(receipt_path) {
        if arg.chars().all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.')) {
            exec_parts.push(arg);
        } else {
            exec_parts.push(systemd_quote_str(&arg)?);
        }
    }
    Ok(format!(
        "[Unit]\n\
Description=Morphz Execution Edge Node\n\
After=network-online.target\n\
Wants=network-online.target\n\
\n\
[Service]\n\
Type=simple\n\
ExecStart={exec_start}\n\
Restart=on-failure\n\
RestartSec=5\n\
{env_lines}\n\
[Install]\n\
WantedBy=default.target\n",
        exec_start = exec_parts.join(" "),
    ))
}

#[cfg(unix)]
fn run_checked_status(program: &str, args: &[&str]) -> Result<(), AppError> {
    let out = std::process::Command::new(program).args(args).output()?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
        let detail = if !stderr.is_empty() { stderr } else { stdout };
        return Err(format!("{program} {} failed: {detail}", args.join(" ")).into());
    }
    Ok(())
}

#[cfg(unix)]
fn pid_is_running(pid: u32) -> bool {
    std::process::Command::new("kill")
        .args(["-0", &pid.to_string()])
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .is_ok_and(|status| status.success())
}

#[cfg(unix)]
fn stop_pidfile_process() -> Result<bool, AppError> {
    let pid_file = service_pid_file()?;
    let Ok(raw) = std::fs::read_to_string(&pid_file) else {
        return Ok(false);
    };
    let pid: u32 = raw.trim().parse().unwrap_or(0);
    if pid > 0 && pid_is_running(pid) {
        let _ = std::process::Command::new("kill")
            .args(["-TERM", &pid.to_string()])
            .status();
        for _ in 0..20 {
            if !pid_is_running(pid) {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
    }
    let _ = std::fs::remove_file(&pid_file);
    Ok(true)
}

#[cfg(target_os = "linux")]
fn spawn_pidfile_service(
    exe: &Path,
    entrypoint: EdgeCliEntrypoint,
    receipt_path: &Path,
) -> Result<(), AppError> {
    use std::os::unix::process::CommandExt;
    stop_pidfile_process()?;
    let (out_log, err_log) = service_logs()?;
    let stdout = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&out_log)?;
    let stderr = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&err_log)?;
    let mut cmd = std::process::Command::new(exe);
    cmd.args(entrypoint.service_run_args(receipt_path))
        .stdin(std::process::Stdio::null())
        .stdout(stdout)
        .stderr(stderr)
        // Put the daemon in its own process group so interactive SIGHUP does not terminate it.
        .process_group(0);
    let child = cmd.spawn()?;
    let pid_file = service_pid_file()?;
    if let Some(parent) = pid_file.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(&pid_file, format!("{}\n", child.id()))?;
    Ok(())
}

fn service_install(receipt_path: &Path, entrypoint: EdgeCliEntrypoint) -> Result<(), AppError> {
    let exe = morphz_edge_executable()?;
    let canonical_receipt =
        std::fs::canonicalize(receipt_path).unwrap_or_else(|_| receipt_path.to_path_buf());
    #[cfg(target_os = "macos")]
    {
        let plist_path = macos_launch_agent_plist_path()?;
        if let Some(parent) = plist_path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let (out_log, err_log) = service_logs()?;
        let plist = render_macos_launch_agent_plist(
            &exe,
            entrypoint,
            &canonical_receipt,
            &out_log,
            &err_log,
        );
        std::fs::write(&plist_path, plist)?;
        let uid = current_unix_uid()?;
        let service_target = format!("gui/{uid}/{MACOS_LAUNCH_AGENT_LABEL}");
        let gui_domain = format!("gui/{uid}");
        let plist_str = plist_path.to_string_lossy().into_owned();
        let _ = std::process::Command::new("launchctl")
            .args(["bootout", &service_target])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status();
        run_checked_status("launchctl", &["bootstrap", &gui_domain, &plist_str])?;
        let _ = std::process::Command::new("launchctl")
            .args(["kickstart", "-k", &service_target])
            .status();
        println!("Installed macOS LaunchAgent: {}", plist_path.display());
        return Ok(());
    }
    #[cfg(target_os = "linux")]
    {
        if systemd_user_available() {
            let unit_path = linux_systemd_unit_path()?;
            if let Some(parent) = unit_path.parent() {
                std::fs::create_dir_all(parent)?;
            }
            std::fs::write(
                &unit_path,
                render_linux_systemd_unit(&exe, entrypoint, &canonical_receipt)?,
            )?;
            run_checked_status("systemctl", &["--user", "daemon-reload"])?;
            run_checked_status(
                "systemctl",
                &["--user", "enable", "--now", "morphz-edge.service"],
            )?;
            run_checked_status("systemctl", &["--user", "restart", "morphz-edge.service"])?;
            println!("Installed systemd user service: {}", unit_path.display());
            return Ok(());
        }
        spawn_pidfile_service(&exe, entrypoint, &canonical_receipt)?;
        println!("Started morphz-edge background daemon (pidfile mode).");
        return Ok(());
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        let _ = (exe, canonical_receipt);
        Err(format!(
            "service install is only supported on macOS and Linux; use '{} run' instead",
            entrypoint.program_name()
        )
        .into())
    }
}

fn service_start(entrypoint: EdgeCliEntrypoint) -> Result<(), AppError> {
    #[cfg(target_os = "macos")]
    {
        let plist_path = macos_launch_agent_plist_path()?;
        if !plist_path.exists() {
            return Err(format!(
                "morphz-edge service is not installed; run the install script or '{} service install' first",
                entrypoint.program_name()
            )
            .into());
        }
        let uid = current_unix_uid()?;
        let service_target = format!("gui/{uid}/{MACOS_LAUNCH_AGENT_LABEL}");
        let gui_domain = format!("gui/{uid}");
        let plist_str = plist_path.to_string_lossy().into_owned();
        let active = std::process::Command::new("launchctl")
            .args(["print", &service_target])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .is_ok_and(|s| s.success());
        if !active {
            run_checked_status("launchctl", &["bootstrap", &gui_domain, &plist_str])?;
        }
        run_checked_status("launchctl", &["kickstart", "-k", &service_target])?;
        println!("Started morphz-edge LaunchAgent.");
        return Ok(());
    }
    #[cfg(target_os = "linux")]
    {
        if systemd_user_available() && linux_systemd_unit_path()?.exists() {
            run_checked_status("systemctl", &["--user", "start", "morphz-edge.service"])?;
            println!("Started morphz-edge systemd user service.");
            return Ok(());
        }
        let receipt_path = default_edge_bootstrap_receipt_path()?;
        if !receipt_path.exists() {
            return Err("morphz-edge service is not installed (no bootstrap receipt found)".into());
        }
        let exe = morphz_edge_executable()?;
        spawn_pidfile_service(&exe, entrypoint, &receipt_path)?;
        println!("Started morphz-edge background daemon.");
        return Ok(());
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        let _ = entrypoint;
        Err("service start is only supported on macOS and Linux".into())
    }
}

fn service_stop() -> Result<(), AppError> {
    #[cfg(target_os = "macos")]
    {
        let uid = current_unix_uid()?;
        let service_target = format!("gui/{uid}/{MACOS_LAUNCH_AGENT_LABEL}");
        let _ = std::process::Command::new("launchctl")
            .args(["bootout", &service_target])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status();
        let _ = stop_pidfile_process();
        println!("Stopped morphz-edge service.");
        return Ok(());
    }
    #[cfg(target_os = "linux")]
    {
        if systemd_user_available() && linux_systemd_unit_path()?.exists() {
            let _ = std::process::Command::new("systemctl")
                .args(["--user", "stop", "morphz-edge.service"])
                .status();
        }
        let _ = stop_pidfile_process();
        println!("Stopped morphz-edge service.");
        return Ok(());
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        Err("service stop is only supported on macOS and Linux".into())
    }
}

fn service_restart(entrypoint: EdgeCliEntrypoint) -> Result<(), AppError> {
    #[cfg(target_os = "macos")]
    {
        let plist_path = macos_launch_agent_plist_path()?;
        if !plist_path.exists() {
            return Err(format!(
                "morphz-edge service is not installed; run '{} service install' first",
                entrypoint.program_name()
            )
            .into());
        }
        let uid = current_unix_uid()?;
        let service_target = format!("gui/{uid}/{MACOS_LAUNCH_AGENT_LABEL}");
        let gui_domain = format!("gui/{uid}");
        let plist_str = plist_path.to_string_lossy().into_owned();
        let _ = std::process::Command::new("launchctl")
            .args(["bootout", &service_target])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status();
        run_checked_status("launchctl", &["bootstrap", &gui_domain, &plist_str])?;
        let _ = std::process::Command::new("launchctl")
            .args(["kickstart", "-k", &service_target])
            .status();
        println!("Restarted morphz-edge LaunchAgent.");
        return Ok(());
    }
    #[cfg(target_os = "linux")]
    {
        if systemd_user_available() && linux_systemd_unit_path()?.exists() {
            run_checked_status("systemctl", &["--user", "restart", "morphz-edge.service"])?;
            println!("Restarted morphz-edge systemd user service.");
            return Ok(());
        }
        let receipt_path = default_edge_bootstrap_receipt_path()?;
        if !receipt_path.exists() {
            return Err("morphz-edge service is not installed (no bootstrap receipt found)".into());
        }
        let exe = morphz_edge_executable()?;
        spawn_pidfile_service(&exe, entrypoint, &receipt_path)?;
        println!("Restarted morphz-edge background daemon.");
        return Ok(());
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        let _ = entrypoint;
        Err("service restart is only supported on macOS and Linux".into())
    }
}

fn service_uninstall() -> Result<(), AppError> {
    service_stop()?;
    #[cfg(target_os = "macos")]
    {
        let plist_path = macos_launch_agent_plist_path()?;
        if plist_path.exists() {
            std::fs::remove_file(&plist_path)?;
        }
        println!("Removed macOS LaunchAgent: {}", plist_path.display());
        return Ok(());
    }
    #[cfg(target_os = "linux")]
    {
        let unit_path = linux_systemd_unit_path()?;
        if unit_path.exists() {
            if systemd_user_available() {
                let _ = std::process::Command::new("systemctl")
                    .args(["--user", "disable", "morphz-edge.service"])
                    .status();
            }
            std::fs::remove_file(&unit_path)?;
            if systemd_user_available() {
                let _ = std::process::Command::new("systemctl")
                    .args(["--user", "daemon-reload"])
                    .status();
            }
        }
        println!("Removed morphz-edge service configuration.");
        return Ok(());
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        Ok(())
    }
}

async fn service_print_status(
    credential_path: &Path,
    online: bool,
    json: bool,
) -> Result<(), AppError> {
    let lock = inspect_edge_node_lock(credential_path)?;
    #[cfg(target_os = "macos")]
    let service_installed = macos_launch_agent_plist_path().is_ok_and(|p| p.exists());
    #[cfg(target_os = "linux")]
    let service_installed = linux_systemd_unit_path().is_ok_and(|p| p.exists())
        || service_pid_file().is_ok_and(|p| p.exists());
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    let service_installed = false;

    let remote = if online {
        Some(verify_edge_credentials(credential_path, None, false).await?)
    } else {
        None
    };

    if json {
        let payload = serde_json::json!({
            "paired": lock.paired,
            "node_id": lock.node_id,
            "server_url": lock.server_url,
            "running": lock.running,
            "service_installed": service_installed,
            "holder": lock.holder,
            "remote": remote,
        });
        println!("{}", serde_json::to_string_pretty(&payload)?);
        return Ok(());
    }

    println!(
        "Edge Node: {} ({})",
        lock.node_id.as_deref().unwrap_or("unpaired"),
        if lock.running { "running" } else { "stopped" }
    );
    if let Some(url) = lock.server_url.as_deref() {
        println!("Gateway: {url}");
    }
    println!(
        "Background Service: {}",
        if service_installed {
            "installed"
        } else {
            "not installed"
        }
    );
    if let Some(holder) = lock.holder {
        println!(
            "Process: pid={} owner={} workspace={}",
            holder.pid, holder.owner, holder.workspace_root
        );
    }
    if let Some(check) = remote {
        println!(
            "Cloud Status: {}{}",
            check.status,
            check
                .detail
                .as_deref()
                .map(|d| format!(" ({d})"))
                .unwrap_or_default()
        );
    }
    Ok(())
}

fn required<'a>(matches: &'a ArgMatches, key: &str) -> &'a str {
    matches
        .get_one::<String>(key)
        .map(String::as_str)
        .expect("Clap validates required options")
}

fn init_logging(log_level: Option<&str>) -> Result<(), AppError> {
    let filter = match log_level {
        Some(level) => EnvFilter::try_new(level)?,
        None => EnvFilter::try_from_default_env()
            .unwrap_or_else(|_| EnvFilter::new("info,morphz=debug")),
    };
    let _ = fmt().with_env_filter(filter).with_target(true).try_init();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn standalone_command_passes_clap_debug_assert() {
        standalone_edge_command().debug_assert();
    }

    #[test]
    fn standalone_run_uses_persistent_workspace_without_overriding_explicit_choices() {
        let mut default = config::AppConfig::default();
        apply_edge_workspace_policy(
            "run",
            None,
            true,
            Some(Path::new("/home/person/.morphz/workspace")),
            &mut default,
        );
        assert_eq!(
            default.permissions.workspace_root,
            "/home/person/.morphz/workspace"
        );

        let mut configured = config::AppConfig::default();
        configured.permissions.workspace_root = "/configured/edge".to_string();
        apply_edge_workspace_policy(
            "run",
            None,
            false,
            Some(Path::new("/home/person/.morphz/workspace")),
            &mut configured,
        );
        assert_eq!(configured.permissions.workspace_root, "/configured/edge");

        apply_edge_workspace_policy(
            "run",
            Some("/cli/edge"),
            true,
            Some(Path::new("/home/person/.morphz/workspace")),
            &mut configured,
        );
        assert_eq!(configured.permissions.workspace_root, "/cli/edge");
    }

    #[test]
    fn standalone_binary_exposes_only_execution_node_commands() {
        let command = standalone_edge_command();
        let commands = command
            .get_subcommands()
            .map(|command| command.get_name())
            .collect::<Vec<_>>();
        assert_eq!(
            commands,
            [
                "bootstrap",
                "pair",
                "run",
                "service-run",
                "status",
                "lock-status",
                "rotate-key",
                "local-leases",
                "verify-credentials",
                "service",
                "revoke-local-lease",
                "update"
            ]
        );
        assert!(!commands.contains(&"pairing-code"));
        assert!(!commands.contains(&"nodes"));
        assert!(!commands.contains(&"revoke"));
    }

    #[test]
    fn lock_workspace_disables_outside_workspace_reads() {
        let mut config = config::AppConfig::default();
        assert!(config.permissions.read_only_outside_workspace);
        apply_service_permission_mode(&mut config, true, true);
        assert_eq!(config.permissions.mode, PermissionMode::Custom);
        assert_eq!(config.permissions.sandbox_mode, SandboxMode::WorkspaceWrite);
        assert!(!config.permissions.network);
        assert!(!config.permissions.read_only_outside_workspace);
    }

    #[test]
    fn bootstrap_requires_pairing_boundaries_and_explicit_full_access() {
        let matches = standalone_edge_command()
            .try_get_matches_from([
                "morphz-edge",
                "--workspace=/tmp/project",
                "bootstrap",
                "--server-url=https://edge.example",
                "--pairing-code=pair_once",
                "--workers=4",
            ])
            .unwrap();
        let bootstrap = matches.subcommand_matches("bootstrap").unwrap();
        assert!(!bootstrap.get_flag("full-access"));
        assert_eq!(bootstrap.get_one::<usize>("workers"), Some(&4));
        assert_eq!(
            matches.get_one::<String>("workspace").map(String::as_str),
            Some("/tmp/project")
        );
    }

    #[test]
    fn standalone_pair_and_run_keep_the_expected_device_options() {
        let pair = standalone_edge_command()
            .try_get_matches_from([
                "morphz-edge",
                "pair",
                "--server-url=https://cloud.example",
                "--pairing-code=pair_once",
                "--node-name=desk",
            ])
            .unwrap();
        assert_eq!(pair.subcommand_name(), Some("pair"));
        let run = standalone_edge_command()
            .try_get_matches_from([
                "morphz-edge",
                "run",
                "--target-id=target-desk",
                "--workers=3",
            ])
            .unwrap();
        assert_eq!(run.subcommand_name(), Some("run"));
        assert_eq!(
            run.subcommand_matches("run")
                .unwrap()
                .get_one::<usize>("workers"),
            Some(&3)
        );
    }

    #[test]
    fn service_run_args_and_manifests_preserve_entrypoint_invocation() {
        let receipt = Path::new("/tmp/morphz/receipt.json");
        assert_eq!(
            EdgeCliEntrypoint::StandaloneBinary.service_run_args(receipt),
            vec!["service-run", "--receipt-file", "/tmp/morphz/receipt.json"]
        );
        assert_eq!(
            EdgeCliEntrypoint::MorphzSubcommand.service_run_args(receipt),
            vec![
                "edge",
                "service-run",
                "--receipt-file",
                "/tmp/morphz/receipt.json"
            ]
        );

        let standalone_plist = render_macos_launch_agent_plist(
            Path::new("/usr/local/bin/morphz-edge"),
            EdgeCliEntrypoint::StandaloneBinary,
            receipt,
            Path::new("/tmp/out.log"),
            Path::new("/tmp/err.log"),
        );
        assert!(standalone_plist.contains(
            "<string>/usr/local/bin/morphz-edge</string>\n    <string>service-run</string>\n    <string>--receipt-file</string>\n    <string>/tmp/morphz/receipt.json</string>"
        ));

        let subcommand_plist = render_macos_launch_agent_plist(
            Path::new("/usr/local/bin/morphz"),
            EdgeCliEntrypoint::MorphzSubcommand,
            receipt,
            Path::new("/tmp/out.log"),
            Path::new("/tmp/err.log"),
        );
        assert!(subcommand_plist.contains(
            "<string>/usr/local/bin/morphz</string>\n    <string>edge</string>\n    <string>service-run</string>\n    <string>--receipt-file</string>\n    <string>/tmp/morphz/receipt.json</string>"
        ));

        let standalone_systemd = render_linux_systemd_unit(
            Path::new("/usr/local/bin/morphz-edge"),
            EdgeCliEntrypoint::StandaloneBinary,
            receipt,
        )
        .unwrap();
        assert!(standalone_systemd.contains(
            "ExecStart=\"/usr/local/bin/morphz-edge\" service-run --receipt-file \"/tmp/morphz/receipt.json\""
        ));

        let subcommand_systemd = render_linux_systemd_unit(
            Path::new("/usr/local/bin/morphz"),
            EdgeCliEntrypoint::MorphzSubcommand,
            receipt,
        )
        .unwrap();
        assert!(subcommand_systemd.contains(
            "ExecStart=\"/usr/local/bin/morphz\" edge service-run --receipt-file \"/tmp/morphz/receipt.json\""
        ));
    }

    fn sample_service_receipt(target_name: Option<&str>) -> EdgeBootstrapReceipt {
        EdgeBootstrapReceipt {
            schema_version: 1,
            client_version: "0.1.0".to_string(),
            installed_at: chrono::Utc::now(),
            node_id: "node_test_1".to_string(),
            server_url: "https://morphz.cloud/edge".to_string(),
            target_name: target_name.map(str::to_string),
            workspace: PathBuf::from("/workspace"),
            workers: 2,
            full_access: false,
            lock_workspace: false,
            auto_update: true,
            credential_path: PathBuf::from("/var/lib/morphz-edge/credentials.json"),
        }
    }

    #[test]
    fn resolve_service_run_target_name_prefers_non_empty_receipt_target_name() {
        let receipt = sample_service_receipt(Some("  Studio Mac  "));
        assert_eq!(
            resolve_service_run_target_name_with_env(&receipt, Some("Cloud Sandbox")),
            Some("Studio Mac".to_string())
        );
    }

    #[test]
    fn resolve_service_run_target_name_uses_sandbox_env_for_legacy_receipt() {
        let empty = sample_service_receipt(Some("   "));
        assert_eq!(
            resolve_service_run_target_name_with_env(&empty, Some("  Cloud Sandbox  ")),
            Some("Cloud Sandbox".to_string())
        );
        let missing = sample_service_receipt(None);
        assert_eq!(
            resolve_service_run_target_name_with_env(&missing, Some("Cloud Sandbox")),
            Some("Cloud Sandbox".to_string())
        );
    }

    #[test]
    fn resolve_service_run_target_name_returns_none_without_receipt_or_sandbox_env() {
        let missing = sample_service_receipt(None);
        assert_eq!(
            resolve_service_run_target_name_with_env(&missing, None),
            None
        );
        assert_eq!(
            resolve_service_run_target_name_with_env(&missing, Some("  ")),
            None
        );
    }
}
