//! Shared Clap definitions; the CLI reference generator needs no Runtime dependencies.

use clap::{Arg, ArgAction, Command};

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
    ]
}

pub fn edge_execution_subcommands() -> Vec<Command> {
    vec![
        Command::new("bootstrap")
            .about("Pair and prepare this computer for user-level background service installation")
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
