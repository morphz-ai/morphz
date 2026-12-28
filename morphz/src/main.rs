use chrono::{Local, SecondsFormat, Utc};
use morphz::approval::ApprovalDecision;
use morphz::cli::{morphz_command, morphz_command_line_parser_for, Invocation};
use morphz::config;
use morphz::harness_package::HarnessPackage;
use morphz::i18n::{locale_from_cli_args, Locale, UiLanguage};
use morphz::llm::{Client, Message, ReasoningEffort, Response, ToolDefinition};
use morphz::memory::{
    CapabilityLeaseScope, ExecutionTargetAuthorizationScope, ExecutionTargetStatus, NewAgent,
    NewCognitiveContext, NewSession, ObjectiveMutation, ObjectiveStatus, QueryFilter,
    SessionMountKind, SessionRecord, SessionStatus, ThreadControlAction, ThreadMutation,
};
use morphz::orchestrator::context::{
    FrameRecallDirection, FrameRecallRequest, RecallSearchRequest,
};
use morphz::permission::{ApprovalPolicy, PermissionMode, ReviewerKind, SandboxMode};
use morphz::provider::auth::{
    OAuthCallbackMode, OAuthFlowKind, OAuthLoginCompletion, OAuthLoginProgress,
};
use morphz::provider::build_configured_client;
use morphz::provider::control::ProviderAccountControlAction;
use morphz::provider::routing::EffectiveProviderCatalog;
use morphz::provider::{list_provider_models, probe_provider};
use morphz::runtime::{
    MorphzRuntime, RuntimeEventStream, RuntimeIdentity, SchedulerQuery, SessionHandle,
};
use morphz::sandbox::{EnforcementStatus, NativeSandbox};
use morphz::sdk::{
    AuthorizeExecutionTargetCommand, CreateNodePairingCodeCommand, CreateObjectiveCommand,
    ExactHarnessRef, ExecutionJobQuery, MorphzSdk, ObjectiveRequestOrigin, SdkErrorCode,
    SendMessageCommand, TrajectoryExportRequest,
};
use morphz::trajectory::{AgentTrajectoryBundle, TrajectoryRights};
use morphz::web::{Server, ServerDefaults};
use std::io::IsTerminal;
use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tracing_subscriber::fmt::MakeWriter;
use tracing_subscriber::{fmt, EnvFilter};

static STDERR_LOGS_SILENCED: AtomicBool = AtomicBool::new(false);

struct ConditionalStderrWriter;

struct ConditionalStderrHandle {
    silenced: bool,
}

impl<'a> MakeWriter<'a> for ConditionalStderrWriter {
    type Writer = ConditionalStderrHandle;

    fn make_writer(&'a self) -> Self::Writer {
        ConditionalStderrHandle {
            silenced: STDERR_LOGS_SILENCED.load(Ordering::Relaxed),
        }
    }
}

impl Write for ConditionalStderrHandle {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        if self.silenced {
            Ok(buf.len())
        } else {
            std::io::stderr().write(buf)
        }
    }

    fn flush(&mut self) -> std::io::Result<()> {
        if self.silenced {
            Ok(())
        } else {
            std::io::stderr().flush()
        }
    }
}

struct SilenceStderrLogsGuard(bool);

impl SilenceStderrLogsGuard {
    fn activate() -> Self {
        Self(STDERR_LOGS_SILENCED.swap(true, Ordering::SeqCst))
    }
}

impl Drop for SilenceStderrLogsGuard {
    fn drop(&mut self) {
        STDERR_LOGS_SILENCED.store(self.0, Ordering::SeqCst);
    }
}

type AppError = Box<dyn std::error::Error + Send + Sync>;

#[derive(Debug, Clone, Copy)]
struct LocalRfc3339Time;

impl tracing_subscriber::fmt::time::FormatTime for LocalRfc3339Time {
    fn format_time(
        &self,
        writer: &mut tracing_subscriber::fmt::format::Writer<'_>,
    ) -> std::fmt::Result {
        write!(
            writer,
            "{}",
            Local::now().to_rfc3339_opts(SecondsFormat::Millis, false)
        )
    }
}

fn init_logging(log_level: Option<&str>, silence_stderr_by_default: bool) -> Result<(), AppError> {
    let filter = match log_level {
        Some(level) => EnvFilter::try_new(level)?,
        None => EnvFilter::try_from_default_env()
            .unwrap_or_else(|_| EnvFilter::new("info,morphz=debug")),
    };
    STDERR_LOGS_SILENCED.store(silence_stderr_by_default, Ordering::SeqCst);

    if std::env::var("MORPHZ_LOG_FORMAT")
        .ok()
        .is_some_and(|value| value.eq_ignore_ascii_case("json"))
    {
        fmt()
            .json()
            .with_env_filter(filter)
            .with_target(true)
            .with_timer(LocalRfc3339Time)
            .with_current_span(true)
            .with_span_list(true)
            .with_writer(ConditionalStderrWriter)
            .try_init()?;
    } else {
        fmt()
            .with_env_filter(filter)
            .with_target(true)
            .with_timer(LocalRfc3339Time)
            .with_writer(ConditionalStderrWriter)
            .try_init()?;
    }
    Ok(())
}

fn main() -> Result<(), AppError> {
    tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .thread_stack_size(8 * 1024 * 1024)
        .build()?
        .block_on(async_main())
}

async fn async_main() -> Result<(), AppError> {
    if morphz::execution_target::run_windows_ssh_askpass_if_requested()? {
        return Ok(());
    }
    if morphz::edge_cli::run_browser_native_host_if_requested().await? {
        return Ok(());
    }
    let args = std::env::args_os().skip(1).collect::<Vec<_>>();
    // Language is needed before Clap can render help or parse errors. Load the
    // host-owned environment and the non-secret configuration layers without
    // mutating the working directory so every UI starts from one preference.
    if let Some(path) = config::host_env_path() {
        let _ = config::load_env(&path.to_string_lossy());
    }
    let locale = locale_from_cli_args(&args)
        .or_else(|| bootstrap_config_language(&args).map(UiLanguage::resolve))
        .unwrap_or_else(Locale::detect);
    let (invocation, matches) = morphz_command_line_parser_for(locale)
        .parse_with_matches(args)
        .unwrap_or_else(|error| error.exit());

    if invocation.command_path() == ["version"] {
        if option_value(&invocation, "format") == Some("json") {
            println!(
                "{}",
                serde_json::json!({
                    "version": morphz::build_info::VERSION,
                    "git_commit": morphz::build_info::GIT_COMMIT,
                    "cognitive_store_contract": morphz::build_info::COGNITIVE_STORE_CONTRACT,
                })
            );
        } else {
            println!("morphz {}", morphz::build_info::VERSION);
        }
        return Ok(());
    }
    if invocation.command_path() == ["completion"] {
        generate_completion(&invocation)?;
        return Ok(());
    }
    if invocation.command_path() == ["harness", "check"]
        || invocation.command_path() == ["harness", "format"]
    {
        if let Some(cwd) = option_value(&invocation, "cwd") {
            std::env::set_current_dir(cwd)?;
        }
        return harness_authoring_command(&invocation);
    }
    if invocation.command_path() == ["harness", "install"]
        && option_value(&invocation, "server-url").is_some()
    {
        return install_harness_remote(&invocation).await;
    }
    if invocation.command_path() == ["storage", "session-io-fence"] {
        if let Some(cwd) = option_value(&invocation, "cwd") {
            std::env::set_current_dir(cwd)?;
        }
        let install = invocation.has_option("install");
        let status = if let Some(path) = option_value(&invocation, "sqlite") {
            let path = std::path::Path::new(path);
            if install {
                morphz::session_io::fence::install_sqlite(path).await?
            } else {
                morphz::session_io::fence::sqlite_status(path).await?
            }
        } else {
            let name = option_value(&invocation, "postgres-url-env")
                .ok_or("An explicit database target is required")?;
            let url = std::env::var(name)
                .map_err(|_| format!("Missing database URL environment variable: {name}"))?;
            if install {
                morphz::session_io::fence::install_postgres(&url).await?
            } else {
                morphz::session_io::fence::postgres_status(&url).await?
            }
        };
        println!("{}", serde_json::to_string_pretty(&status)?);
        return Ok(());
    }
    if morphz::update::handle(&invocation, locale).await? {
        return Ok(());
    }

    let tui_mode = should_use_tui(&invocation)?;
    // Resolve the host-owned environment file before `--cwd` changes the
    // process directory. A project `.env` must never be able to redirect an
    // already-exported host credential to a project-controlled endpoint.
    if let Some(raw_home) = std::env::var_os("MORPHZ_HOME").filter(|value| !value.is_empty()) {
        let home_path = PathBuf::from(&raw_home);
        if home_path.is_relative() {
            std::env::set_var("MORPHZ_HOME", absolute_path(&home_path));
        }
    }
    if let Some(raw_env_file) =
        std::env::var_os("MORPHZ_ENV_FILE").filter(|value| !value.is_empty())
    {
        let env_path = PathBuf::from(&raw_env_file);
        if env_path.is_relative() {
            std::env::set_var("MORPHZ_ENV_FILE", absolute_path(&env_path));
        }
    }
    if invocation.command_path().first().map(String::as_str) == Some("edge")
        && !matches!(
            invocation.command_path().get(1).map(String::as_str),
            Some("pairing-code" | "nodes" | "revoke")
        )
    {
        let edge_matches = matches
            .subcommand_matches("edge")
            .expect("Clap matched edge subcommand");
        let ctx = morphz::edge_cli::EdgeCliRuntimeContext {
            entrypoint: morphz::edge_cli::EdgeCliEntrypoint::MorphzSubcommand,
            config: matches.get_one::<String>("config-file").cloned(),
            profile: matches.get_one::<String>("profile").cloned(),
            cwd: matches.get_one::<String>("cwd").cloned(),
            log_level: matches.get_one::<String>("log-level").cloned(),
            format_json: matches
                .get_one::<String>("format")
                .is_some_and(|value| value == "json"),
            set_overrides: invocation
                .option("set")
                .map(|option| option.occurrences().iter().flatten().cloned().collect())
                .unwrap_or_default(),
        };
        return morphz::edge_cli::run_edge_matches(edge_matches, ctx).await;
    }
    let host_env_path = config::host_env_path().map(|path| absolute_path(&path));
    if let Some(cwd) = option_value(&invocation, "cwd") {
        std::env::set_current_dir(cwd)
            .map_err(|error| format!("无法切换工作目录到 '{cwd}': {error}"))?;
    }
    let silence_stderr_by_default = tui_mode && invocation.command_path() != ["setup"];
    init_logging(
        option_value(&invocation, "log-level"),
        silence_stderr_by_default,
    )?;

    if let Some(path) = host_env_path {
        if let Err(error) = config::load_env(&path.to_string_lossy()) {
            if error.kind() != std::io::ErrorKind::NotFound {
                tracing::warn!(event_code = "app.user_env.load_failed", %error, path = %path.display(), "Failed to load the user-level Morphz environment file");
            }
        } else {
            tracing::debug!(event_code = "app.user_env.loaded", path = %path.display(), "Loaded the user-level Morphz environment file");
        }
    }

    let cwd = std::env::current_dir()?;
    let explicit_config_path = selected_config_path(&invocation);
    let active_profile = if invocation.has_option("profile") {
        None
    } else {
        config::active_profile()?
    };
    let selected_profile = option_value(&invocation, "profile").or(active_profile.as_deref());
    let mut resolved = resolve_invocation_config(
        &invocation,
        &cwd,
        explicit_config_path.as_deref(),
        selected_profile,
    )?;

    let mut setup_oauth_account = None;
    let mut setup_shutdown: Option<PersistentShutdown> = None;

    // Setup is a host-side control-plane action. It must be available before
    // database/runtime initialization and, most importantly, before a model
    // credential exists.
    if invocation.command_path() == ["setup"] && tui_mode {
        setup_shutdown = Some(PersistentShutdown::install());
        let _silence_guard = SilenceStderrLogsGuard::activate();
        let result = match morphz::setup::run_interactive_setup_with_theme(
            resolved.config.ui.language.resolve(),
            resolved.config.tui.theme,
        )
        .await
        {
            Ok(result) => result,
            Err(error) => {
                drop(_silence_guard);
                if let Some(signal) = exit_if_setup_terminated(error.as_ref()) {
                    exit_aborted_by_shutdown_signal(signal);
                }
                return Err(error);
            }
        };
        drop(_silence_guard);
        setup_oauth_account = result.oauth_account;
        if setup_oauth_account.is_none() {
            return Ok(());
        }
        // OAuth login is deliberately not implemented inside Setup. Re-load
        // the atomically persisted Provider graph, then enter the exact same
        // Runtime/AuthAdapter path used by CLI, HTTP and Dashboard.
        resolved = resolve_invocation_config(
            &invocation,
            &cwd,
            explicit_config_path.as_deref(),
            selected_profile,
        )?;
    }

    let interactive_terminal = std::io::stdin().is_terminal() && std::io::stdout().is_terminal();
    if should_run_first_time_setup_with_terminal(
        &invocation,
        &resolved.config,
        interactive_terminal,
    ) {
        setup_shutdown = Some(PersistentShutdown::install());
        println!("{}", resolved.config.ui.language.resolve().text(
            "No model service is configured. Opening first-run setup.\nMorphz does not automatically load a workspace .env; credentials use user-level configuration.\n",
            "尚未配置模型服务，正在进入首次启动设置。\nMorphz 不会自动读取工作目录中的 .env；凭证使用用户级配置。\n",
        ));
        let _silence_guard = SilenceStderrLogsGuard::activate();
        let result = match morphz::setup::run_interactive_setup_with_theme(
            resolved.config.ui.language.resolve(),
            resolved.config.tui.theme,
        )
        .await
        {
            Ok(result) => result,
            Err(error) => {
                drop(_silence_guard);
                if let Some(signal) = exit_if_setup_terminated(error.as_ref()) {
                    exit_aborted_by_shutdown_signal(signal);
                }
                return Err(error);
            }
        };
        drop(_silence_guard);
        setup_oauth_account = result.oauth_account;
        // The setup wizard writes the managed user layer. Re-resolve all
        // layers so this very invocation can continue into the TUI without a
        // restart, while preserving Profile/project/CLI precedence.
        resolved = resolve_invocation_config(
            &invocation,
            &cwd,
            explicit_config_path.as_deref(),
            selected_profile,
        )?;
    }
    if dispatch_config_command(&invocation, &resolved)? {
        return Ok(());
    }
    let mut protected_config_paths = resolved
        .loaded_paths()
        .map(Path::to_path_buf)
        .collect::<Vec<_>>();
    // This opt-in comes only from the host environment, never project config.
    let host_tools_path = std::env::var_os("MORPHZ_HOST_TOOLS_FILE").map(PathBuf::from);
    let host_tools = if let Some(path) = host_tools_path.as_ref() {
        let tools = morphz::host_tools::load_extensions(path)?;
        protected_config_paths.push(path.clone());
        if let Some(parent) = path.parent().filter(|p| p.parent().is_some()) {
            protected_config_paths.push(parent.to_path_buf());
        }
        tools
    } else {
        morphz::host_tools::HostExtensions::default()
    };
    if invocation.command_path() == ["serve"] {
        if let Ok(namespace) = std::env::var("MORPHZ_PERSONAL_WORKSPACE_NAMESPACE") {
            resolved.enable_personal_workspace(&namespace)?;
        }
    }
    let mut app_config = resolved.config;
    let tool_policy = morphz::runtime::RuntimeToolPolicy::from_environment();
    apply_command_tools(
        &mut app_config.tools,
        &invocation,
        host_tools_path.is_some(),
        &tool_policy,
    );
    app_config.session_io.formats.extend(host_tools.formats);
    let explicit_sqlite_path = std::env::var("MORPHZ_STORAGE_SQLITE_PATH")
        .ok()
        .filter(|path| !path.trim().is_empty());
    if let Some(path) = explicit_sqlite_path.as_ref() {
        app_config.storage.sqlite.path.clone_from(path);
    }
    if dispatch_experiment_command(&invocation, &app_config)? {
        return Ok(());
    }
    ensure_selected_persistent_workspace(&app_config)?;
    morphz::experimental::require_all_enabled_compiled(&app_config.experimental.enabled)?;
    validate_coding_eval_storage_isolation(
        tool_policy.coding_eval,
        app_config.storage.backend,
        explicit_sqlite_path.as_deref(),
    )?;
    protect_runtime_files(&mut app_config, &protected_config_paths);

    let default_agent_id =
        std::env::var("MORPHZ_AGENT_ID").unwrap_or_else(|_| "default-agent".to_string());
    let default_context_id =
        std::env::var("MORPHZ_CONTEXT_ID").unwrap_or_else(|_| "context-default".to_string());
    let identity = RuntimeIdentity {
        agent_id: default_agent_id.clone(),
        context_id: default_context_id.clone(),
        principal_id: std::env::var("MORPHZ_PRINCIPAL_ID")
            .unwrap_or_else(|_| "principal-default".to_string()),
    };
    let needs_workers = command_needs_llm(&invocation);
    let pending_setup_oauth = setup_oauth_account.is_some();
    let client = build_client_for_mode(
        &invocation,
        &app_config,
        needs_workers,
        invocation.command_path() == ["setup"] || pending_setup_oauth,
    )?;
    let trusted_gateway_serve = invocation.command_path() == ["serve"]
        && app_config.server.identity.mode == config::ServerIdentityMode::TrustedGateway;
    let mut runtime_builder = MorphzRuntime::builder(app_config.clone(), client)
        .identity(identity)
        .tool_policy(tool_policy)
        .principal_first_seen_cues(trusted_gateway_serve);
    for tool in host_tools.tools {
        runtime_builder = runtime_builder.extra_tool(tool);
    }
    for source in host_tools.read_sources {
        runtime_builder = runtime_builder.read_source(source);
    }
    for source in host_tools.search_sources {
        runtime_builder = runtime_builder.search_source(source);
    }
    let bootstrap_runtime = async {
        let runtime = runtime_builder.build().await?;
        let serves_runtime = pending_setup_oauth
            || matches!(
                invocation.command_path().join(" ").as_str(),
                "serve" | "dashboard" | "setup"
            );
        if needs_workers && !serves_runtime {
            runtime.start().await?;
        } else {
            // Servers must bind their authenticated API before recovery dispatches
            // Host tools: the Host verifies the original Thread/input through that
            // API. Starting workers first races that authority check on every restart.
            // Read-only commands only need the identity records, never workers.
            ensure_cli_identity_records(&runtime, &default_agent_id, &default_context_id).await?;
        }
        if !trusted_gateway_serve {
            let sdk = MorphzSdk::new(runtime.clone());
            sdk.adopt_sessions_for_default_principal(sdk.default_principal(), true)
                .await?;
        }
        Ok::<MorphzRuntime, AppError>(runtime)
    };
    let runtime = if let Some(shutdown) = setup_shutdown.as_mut() {
        // `SetupTerminal` installed process-wide Unix signal handlers; keep the
        // startup/migration gap responsive until TUI/command handlers take over.
        tokio::select! {
            biased;
            signal = shutdown.recv() => exit_aborted_by_shutdown_signal(signal),
            result = bootstrap_runtime => result?,
        }
    } else {
        bootstrap_runtime.await?
    };

    if let Some(account_id) = setup_oauth_account.as_deref() {
        STDERR_LOGS_SILENCED.store(false, Ordering::SeqCst);
        let locale = app_config.ui.language.resolve();
        return start_provider_account_login_for(
            &runtime,
            account_id,
            false,
            locale,
            setup_shutdown,
        )
        .await;
    }

    dispatch_runtime_command(
        invocation,
        runtime,
        app_config,
        default_agent_id,
        default_context_id,
        tui_mode,
        setup_shutdown,
    )
    .await
}

fn validate_coding_eval_storage_isolation(
    coding_eval: bool,
    backend: config::StorageBackend,
    explicit_sqlite_path: Option<&str>,
) -> Result<(), AppError> {
    if coding_eval
        && backend == config::StorageBackend::Sqlite
        && explicit_sqlite_path.is_none_or(|path| path.trim().is_empty())
    {
        return Err(
            "Coding evaluation with SQLite requires an explicit MORPHZ_STORAGE_SQLITE_PATH. Refusing to reuse the working directory's default morphz.db; allocate one database path per benchmark run."
                .into(),
        );
    }
    Ok(())
}

fn bootstrap_config_language(args: &[std::ffi::OsString]) -> Option<UiLanguage> {
    let initial_cwd = std::env::current_dir().ok()?;
    let cwd = bootstrap_option_value(args, "cwd", Some('C'))
        .map(PathBuf::from)
        .map(|path| {
            if path.is_absolute() {
                path
            } else {
                initial_cwd.join(path)
            }
        })
        .unwrap_or(initial_cwd);
    let explicit_path = bootstrap_option_value(args, "config-file", None)
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("MORPHZ_CONFIG_PATH").map(PathBuf::from));
    let profile = bootstrap_option_value(args, "profile", Some('p'))
        .or_else(|| config::active_profile().ok().flatten());
    config::resolve_config(&cwd, explicit_path.as_deref(), profile.as_deref())
        .ok()
        .map(|resolved| resolved.config.ui.language)
}

fn bootstrap_option_value(
    args: &[std::ffi::OsString],
    long: &str,
    short: Option<char>,
) -> Option<String> {
    let long_flag = format!("--{long}");
    for (index, argument) in args.iter().enumerate() {
        let argument = argument.to_str()?;
        if let Some(value) = argument.strip_prefix(&format!("{long_flag}=")) {
            return Some(value.to_string());
        }
        if argument == long_flag {
            return args
                .get(index + 1)
                .and_then(|value| value.to_str())
                .map(str::to_string);
        }
        if let Some(short) = short {
            let short_flag = format!("-{short}");
            if argument == short_flag {
                return args
                    .get(index + 1)
                    .and_then(|value| value.to_str())
                    .map(str::to_string);
            }
            if let Some(value) = argument
                .strip_prefix(&short_flag)
                .filter(|value| !value.is_empty())
            {
                return Some(value.to_string());
            }
        }
    }
    None
}

fn generate_completion(invocation: &Invocation) -> Result<(), AppError> {
    let shell = invocation
        .prompt_args()
        .first()
        .ok_or("completion 缺少 SHELL")?
        .parse::<clap_complete::Shell>()
        .map_err(|error| format!("无法识别 completion Shell: {error}"))?;
    let mut command = morphz_command();
    clap_complete::generate(shell, &mut command, "morphz", &mut std::io::stdout());
    Ok(())
}

async fn ensure_cli_identity_records(
    runtime: &MorphzRuntime,
    agent_id: &str,
    active_context_id: &str,
) -> Result<(), AppError> {
    let root_context_id = runtime
        .get_agent(agent_id)
        .await?
        .map(|agent| agent.root_context_id)
        .unwrap_or_else(|| active_context_id.to_string());
    runtime
        .ensure_agent(NewAgent {
            id: agent_id.to_string(),
            title: "默认 Agent".to_string(),
            root_context_id,
        })
        .await?;
    runtime
        .ensure_context(NewCognitiveContext {
            id: active_context_id.to_string(),
            agent_id: agent_id.to_string(),
            title: "默认认知 Context".to_string(),
        })
        .await?;
    Ok(())
}

fn option_value<'a>(invocation: &'a Invocation, name: &str) -> Option<&'a str> {
    invocation
        .option(name)
        .and_then(|option| option.last_value())
}

fn switch_enabled(invocation: &Invocation, name: &str) -> Result<bool, AppError> {
    let Some(option) = invocation.option(name) else {
        return Ok(false);
    };
    match option.last_value() {
        None => Ok(true),
        Some(value) => match value.trim().to_ascii_lowercase().as_str() {
            "1" | "true" | "yes" | "on" => Ok(true),
            "0" | "false" | "no" | "off" => Ok(false),
            _ => Err(format!("--{name} 需要布尔值 true/false").into()),
        },
    }
}

fn should_use_tui(invocation: &Invocation) -> Result<bool, AppError> {
    should_use_tui_with_terminal(
        invocation,
        std::io::stdin().is_terminal() && std::io::stdout().is_terminal(),
        setup_environment_is_headless(),
    )
}

fn should_use_tui_with_terminal(
    invocation: &Invocation,
    interactive_terminal: bool,
    headless_setup: bool,
) -> Result<bool, AppError> {
    let force_tui = switch_enabled(invocation, "tui")?;
    let force_plain = switch_enabled(invocation, "plain")?;
    if force_tui && force_plain {
        return Err("--tui 与 --plain 不能同时使用".into());
    }
    let command = invocation.command_path().join(" ");
    if command == "setup" {
        if force_plain {
            return Err(
                "morphz setup 默认使用 Dashboard；终端向导请使用 --tui，不能使用 --plain".into(),
            );
        }
        let no_open = switch_enabled(invocation, "no-open")?;
        return Ok(force_tui || (interactive_terminal && headless_setup && !no_open));
    }
    let conversational = matches!(command.as_str(), "" | "resume" | "session resume");
    Ok(conversational && !force_plain && (force_tui || interactive_terminal))
}

fn setup_environment_is_headless() -> bool {
    let ssh_session = ["SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY"]
        .iter()
        .any(|name| std::env::var_os(name).is_some_and(|value| !value.is_empty()));
    let display = std::env::var_os("DISPLAY").is_some_and(|value| !value.is_empty());
    let wayland_display =
        std::env::var_os("WAYLAND_DISPLAY").is_some_and(|value| !value.is_empty());
    setup_environment_is_headless_for(std::env::consts::OS, ssh_session, display, wayland_display)
}

fn setup_environment_is_headless_for(
    operating_system: &str,
    ssh_session: bool,
    display: bool,
    wayland_display: bool,
) -> bool {
    ssh_session || (operating_system == "linux" && !display && !wayland_display)
}

fn selected_config_path(invocation: &Invocation) -> Option<PathBuf> {
    option_value(invocation, "config-file")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("MORPHZ_CONFIG_PATH").map(PathBuf::from))
}

fn resolve_invocation_config(
    invocation: &Invocation,
    cwd: &Path,
    explicit_config_path: Option<&Path>,
    selected_profile: Option<&str>,
) -> Result<config::ResolvedConfig, AppError> {
    let mut resolved = config::resolve_config(cwd, explicit_config_path, selected_profile)?;
    for warning in &resolved.warnings {
        tracing::warn!(
            event_code = "app.startup.warning",
            warning,
            "Morphz startup warning"
        );
    }
    resolved.config.apply_runtime_env_overrides()?;
    mark_environment_config_sources(&mut resolved);
    let set_overrides: Vec<String> = invocation
        .option("set")
        .map(|option| option.occurrences().iter().flatten().cloned().collect())
        .unwrap_or_default();
    resolved.apply_cli_set_overrides(&set_overrides)?;
    apply_cli_config(invocation, &mut resolved.config)?;
    mark_cli_config_sources(invocation, &mut resolved);
    apply_default_workspace_policy(invocation, cwd, &mut resolved)?;
    Ok(resolved)
}

fn apply_default_workspace_policy(
    invocation: &Invocation,
    launch_directory: &Path,
    resolved: &mut config::ResolvedConfig,
) -> Result<(), AppError> {
    if resolved.source_for("permissions.workspace_root") != "built-in-default" {
        return Ok(());
    }
    let persistent_workspace = config::morphz_workspace_dir().ok_or_else(|| {
        "cannot determine the default Morphz Workspace; set MORPHZ_HOME or permissions.workspace_root"
            .to_string()
    })?;
    apply_default_workspace_policy_at(
        invocation,
        launch_directory,
        &persistent_workspace,
        resolved,
    );
    Ok(())
}

fn apply_default_workspace_policy_at(
    invocation: &Invocation,
    launch_directory: &Path,
    persistent_workspace: &Path,
    resolved: &mut config::ResolvedConfig,
) {
    let persistent_workspace = persistent_workspace.to_string_lossy().into_owned();
    let command = invocation.command_path().join(" ");
    if matches!(
        command.as_str(),
        "serve" | "dashboard" | "setup" | "edge run"
    ) {
        resolved.config.permissions.workspace_root = persistent_workspace;
        resolved.mark_source(
            "permissions.workspace_root",
            "runtime-default:persistent-service-workspace",
        );
        return;
    }

    let write_roots_were_default =
        resolved.source_for("permissions.write_roots") == "built-in-default";
    resolved.config.permissions.workspace_root = launch_directory.to_string_lossy().into_owned();
    if !resolved
        .config
        .permissions
        .write_roots
        .contains(&persistent_workspace)
    {
        resolved
            .config
            .permissions
            .write_roots
            .push(persistent_workspace);
    }
    resolved.mark_source(
        "permissions.workspace_root",
        "runtime-default:foreground-launch-directory",
    );
    if write_roots_were_default {
        resolved.mark_source(
            "permissions.write_roots",
            "runtime-default:persistent-user-workspace",
        );
    }
}

fn ensure_selected_persistent_workspace(app_config: &config::AppConfig) -> Result<(), AppError> {
    let Some(persistent_workspace) = config::morphz_workspace_dir() else {
        return Ok(());
    };
    let selected = Path::new(&app_config.permissions.workspace_root) == persistent_workspace
        || app_config
            .permissions
            .write_roots
            .iter()
            .any(|root| Path::new(root) == persistent_workspace);
    if selected {
        config::ensure_morphz_workspace_dir()?;
    }
    Ok(())
}

fn should_run_first_time_setup_with_terminal(
    invocation: &Invocation,
    app_config: &config::AppConfig,
    interactive_terminal: bool,
) -> bool {
    if !interactive_terminal || switch_enabled(invocation, "plain").unwrap_or(false) {
        return false;
    }
    let command = invocation.command_path().join(" ");
    let interactive_conversation = matches!(command.as_str(), "" | "resume" | "session resume");
    interactive_conversation
        && option_value(invocation, "provider").is_none()
        && option_value(invocation, "model").is_none()
        && app_config.llm.provider.is_none()
        && app_config.llm.model.trim().is_empty()
        && app_config.llm.models.is_empty()
        && app_config.model_routes.is_empty()
}

fn dispatch_config_command(
    invocation: &Invocation,
    resolved: &config::ResolvedConfig,
) -> Result<bool, AppError> {
    let command = invocation.command_path().join(" ");
    if !matches!(
        command.as_str(),
        "config" | "config show" | "config check" | "config path" | "config explain"
    ) {
        return Ok(false);
    }
    if command == "config path" {
        if resolved.layers.is_empty() {
            println!("未加载配置文件；当前仅使用内置默认值");
        } else {
            for layer in &resolved.layers {
                println!("{}\t{}", layer.kind.as_str(), layer.path.display());
            }
        }
        return Ok(true);
    }
    if command == "config check" {
        morphz::experimental::require_all_enabled_compiled(&resolved.config.experimental.enabled)?;
        println!("配置有效：{} 个文件层", resolved.layers.len());
        for warning in &resolved.warnings {
            println!("警告：{warning}");
        }
    } else if command == "config explain" {
        let rows = config_explain_rows(resolved)?;
        if json_output(invocation) {
            println!("{}", serde_json::to_string_pretty(&rows)?);
        } else {
            for row in rows {
                println!(
                    "{} = {}\tsource={}\tchain={}",
                    row["key"].as_str().unwrap_or_default(),
                    row["value"].as_str().unwrap_or_default(),
                    row["source"].as_str().unwrap_or_default(),
                    row["chain"].as_str().unwrap_or_default()
                );
            }
        }
    } else {
        println!("{:#?}", resolved.config);
    }
    Ok(true)
}

fn config_explain_rows(
    resolved: &config::ResolvedConfig,
) -> Result<Vec<serde_json::Value>, AppError> {
    let value = toml::Value::try_from(&resolved.config)?;
    let mut leaves = Vec::new();
    collect_config_leaves(&value, "", &mut leaves);
    Ok(leaves
        .into_iter()
        .map(|(key, value)| {
            let source = resolved.source_for(&key);
            let chain = resolved.source_history_for(&key).join(" -> ");
            serde_json::json!({
                "key": key,
                "value": display_config_value(&key, &value),
                "source": source,
                "chain": chain,
            })
        })
        .collect())
}

fn collect_config_leaves(
    value: &toml::Value,
    prefix: &str,
    output: &mut Vec<(String, toml::Value)>,
) {
    match value {
        toml::Value::Table(table) if !table.is_empty() => {
            for (key, value) in table {
                let path = if prefix.is_empty() {
                    key.clone()
                } else {
                    format!("{prefix}.{key}")
                };
                collect_config_leaves(value, &path, output);
            }
        }
        _ if !prefix.is_empty() => output.push((prefix.to_string(), value.clone())),
        _ => {}
    }
}

fn display_config_value(key: &str, value: &toml::Value) -> String {
    let lowered = key.to_ascii_lowercase();
    if lowered.contains("api_key")
        || lowered.contains("password")
        || lowered.contains("secret")
        || lowered.contains(".headers.")
        || lowered.ends_with(".command")
    {
        return "<redacted>".to_string();
    }
    value.to_string()
}

fn mark_environment_config_sources(resolved: &mut config::ResolvedConfig) {
    for (variable, key) in [
        ("MORPHZ_STORAGE_BACKEND", "storage.backend"),
        ("MORPHZ_COGNITIVE_STORE", "storage.cognitive_store"),
        (
            "MORPHZ_POSTGRES_MAX_CONNECTIONS",
            "storage.postgres.max_connections",
        ),
        ("MORPHZ_SERVER_IDENTITY_MODE", "server.identity.mode"),
        (
            "MORPHZ_SERVER_IDENTITY_PROVIDER_ID",
            "server.identity.provider_id",
        ),
        (
            "MORPHZ_SERVER_IDENTITY_SERVICE_TOKEN_ENV",
            "server.identity.service_token_env",
        ),
        ("MORPHZ_LLM_MODEL", "llm.model"),
        ("MORPHZ_LLM_PROVIDER", "llm.provider"),
        ("MORPHZ_WORKSPACE_ROOT", "permissions.workspace_root"),
        ("MORPHZ_ARTIFACT_DIR", "background_task.artifact_dir"),
        ("MORPHZ_EXEC_NETWORK", "permissions.network"),
        ("MORPHZ_PERMISSION_MODE", "permissions.mode"),
        (
            "MORPHZ_CONTEXT_SOFT_TOKEN_LIMIT",
            "orchestrator.context_soft_token_limit",
        ),
        (
            "MORPHZ_CONTEXT_HARD_TOKEN_LIMIT",
            "orchestrator.context_hard_token_limit",
        ),
        (
            "MORPHZ_CONTEXT_MAINTENANCE_RESERVE_TOKENS",
            "orchestrator.context_maintenance_reserve_tokens",
        ),
        (
            "MORPHZ_CONTEXT_TRANSACTIONS_ENABLED",
            "orchestrator.context_transactions_enabled",
        ),
        (
            "MORPHZ_LLM_CONNECT_TIMEOUT_SECS",
            "llm.connect_timeout_secs",
        ),
        (
            "MORPHZ_LLM_STREAM_IDLE_TIMEOUT_SECS",
            "llm.stream_idle_timeout_secs",
        ),
        (
            "MORPHZ_LLM_FIRST_BYTE_TIMEOUT_SECS",
            "llm.first_byte_timeout_secs",
        ),
        ("MORPHZ_LLM_MAX_OUTPUT_TOKENS", "llm.max_output_tokens"),
        ("MORPHZ_LLM_REASONING_EFFORT", "llm.reasoning_effort"),
        ("MORPHZ_LANGUAGE", "ui.language"),
        ("MORPHZ_EXPERIMENTAL_FEATURES", "experimental.enabled"),
    ] {
        if std::env::var_os(variable).is_some() {
            resolved.mark_source(key, format!("environment:{variable}"));
        }
    }
}

fn mark_cli_config_sources(invocation: &Invocation, resolved: &mut config::ResolvedConfig) {
    for (option, key) in [
        ("model", "llm.model"),
        ("reasoning-effort", "llm.reasoning_effort"),
        ("bind", "server.bind"),
        ("sandbox", "permissions.sandbox_mode"),
        ("approval", "permissions.approval_policy"),
        ("theme", "tui.theme"),
        ("language", "ui.language"),
        ("network", "permissions.network"),
        ("add-dir", "permissions.read_roots/write_roots"),
        ("enable-experimental", "experimental.enabled"),
        (
            "coordination-mesh",
            "experimental.cognitive_coordination.mesh",
        ),
    ] {
        if invocation.has_option(option) {
            resolved.mark_source(key, format!("cli:--{option}"));
        }
    }
}

fn absolute_path(path: &Path) -> PathBuf {
    if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .join(path)
    }
}

fn make_permissions_custom(config: &mut config::AppConfig) {
    if config.permissions.mode != PermissionMode::Custom {
        let (sandbox, approval, reviewer) = config.permissions.preset();
        config.permissions.sandbox_mode = sandbox;
        config.permissions.approval_policy = approval;
        config.permissions.reviewer = reviewer;
        config.permissions.mode = PermissionMode::Custom;
    }
}

fn apply_cli_config(
    invocation: &Invocation,
    app_config: &mut config::AppConfig,
) -> Result<(), AppError> {
    if let Some(model) = option_value(invocation, "model") {
        if model.trim().is_empty() {
            return Err("--model 不能为空".into());
        }
        app_config.llm.model = model.to_string();
    }
    if let Some(effort) = option_value(invocation, "reasoning-effort") {
        app_config.llm.reasoning_effort =
            Some(ReasoningEffort::parse(effort).ok_or_else(|| {
                format!("未知推理深度 '{effort}'；可用 none、low、medium、high、xhigh、max")
            })?);
    }
    if let Some(bind) = option_value(invocation, "bind") {
        app_config.server.bind = bind.to_string();
    }
    if let Some(theme) = option_value(invocation, "theme") {
        app_config.tui.theme = config::TuiTheme::parse(theme).ok_or_else(|| {
            format!("未知 TUI 主题 '{theme}'；可用 system、mono、iris、cyan、coral、no-color")
        })?;
    }
    if let Some(language) = option_value(invocation, "language") {
        app_config.ui.language = UiLanguage::parse(language)
            .ok_or_else(|| format!("未知界面语言 '{language}'；可用 auto、en、zh-CN"))?;
    }
    if let Some(sandbox) = option_value(invocation, "sandbox") {
        make_permissions_custom(app_config);
        app_config.permissions.sandbox_mode = match sandbox {
            "workspace-write" => SandboxMode::WorkspaceWrite,
            "full-access" | "danger-full-access" => SandboxMode::DangerFullAccess,
            "read-only" => {
                return Err(
                    "read-only Sandbox 尚无真实 Backend；为避免虚假安全语义，本版本拒绝启用".into(),
                );
            }
            _ => return Err(format!("未知 Sandbox 模式 '{sandbox}'").into()),
        };
    }
    if let Some(approval) = option_value(invocation, "approval") {
        make_permissions_custom(app_config);
        match approval {
            "human" | "ask" => {
                app_config.permissions.approval_policy = ApprovalPolicy::OnRequest;
                app_config.permissions.reviewer = ReviewerKind::User;
            }
            "auto" | "auto-review" => {
                app_config.permissions.approval_policy = ApprovalPolicy::OnRequest;
                app_config.permissions.reviewer = ReviewerKind::AutoReview;
            }
            "never" | "deny" => {
                app_config.permissions.approval_policy = ApprovalPolicy::Never;
                app_config.permissions.reviewer = ReviewerKind::Deny;
            }
            _ => return Err(format!("未知审批模式 '{approval}'").into()),
        }
    }
    if invocation.has_option("network") {
        app_config.permissions.network = switch_enabled(invocation, "network")?;
    }
    if let Some(add_dirs) = invocation.option("add-dir") {
        for value in add_dirs.occurrences().iter().flatten() {
            app_config.permissions.read_roots.push(value.clone());
            app_config.permissions.write_roots.push(value.clone());
        }
    }
    if let Some(features) = invocation.option("enable-experimental") {
        app_config.experimental.enabled.extend(
            features
                .occurrences()
                .iter()
                .flatten()
                .map(|name| name.trim())
                .filter(|name| !name.is_empty())
                .map(str::to_string),
        );
    }
    if let Some(mesh) = option_value(invocation, "coordination-mesh") {
        let mesh = mesh.trim();
        if mesh.is_empty() {
            return Err("--coordination-mesh must not be empty".into());
        }
        app_config
            .experimental
            .enabled
            .insert(morphz::experimental::COGNITIVE_COORDINATION.to_string());
        app_config.experimental.cognitive_coordination.mesh = Some(mesh.to_string());
        let participant = app_config
            .experimental
            .cognitive_coordination
            .participant
            .get_or_insert_with(config::CognitiveCoordinationParticipantConfig::default);
        if let Some(agent_id) = option_value(invocation, "agent") {
            participant.agent_id = agent_id.to_string();
        }
        if let Some(context_id) = option_value(invocation, "context") {
            participant.context_id = context_id.to_string();
        }
        // --session selects the local interactive Session only. A Mesh node
        // never publishes that Session as its durable participant identity.
        participant.session_id.clear();
    }
    morphz::experimental::validate_enabled(&app_config.experimental.enabled)?;
    if let Some(format) = option_value(invocation, "format") {
        if !matches!(format, "human" | "json") {
            return Err("--format 只支持 human 或 json".into());
        }
    }
    Ok(())
}

fn dispatch_experiment_command(
    invocation: &Invocation,
    app_config: &config::AppConfig,
) -> Result<bool, AppError> {
    let command = invocation.command_path().join(" ");
    if !matches!(
        command.as_str(),
        "experiment" | "experiment list" | "experiment check"
    ) {
        return Ok(false);
    }

    let statuses = morphz::experimental::statuses(&app_config.experimental.enabled)?;
    if command == "experiment check" {
        let name = invocation
            .prompt_args()
            .first()
            .ok_or("morphz experiment check requires FEATURE")?;
        let permit = morphz::experimental::require_enabled(&app_config.experimental.enabled, name)?;
        let feature = permit.feature();
        if json_output(invocation) {
            let status = statuses
                .into_iter()
                .find(|status| status.name == feature.name)
                .expect("known feature has a status");
            println!("{}", serde_json::to_string_pretty(&status)?);
        } else {
            println!("{}: available (experimental)", feature.name);
        }
        return Ok(true);
    }

    if json_output(invocation) {
        println!("{}", serde_json::to_string_pretty(&statuses)?);
    } else {
        for status in statuses {
            println!(
                "{}\tcompiled={}\tenabled={}\tavailable={}\t{}",
                status.name, status.compiled, status.enabled, status.available, status.summary
            );
        }
    }
    Ok(true)
}

fn protect_runtime_files(app_config: &mut config::AppConfig, config_paths: &[PathBuf]) {
    let mut paths = config_paths.to_vec();
    paths.extend(std::env::current_exe().ok());
    if let Some(home) = config::morphz_home_dir() {
        paths.extend(runtime_control_plane_paths(&home));
    }
    if let Some(home) = host_user_home_dir() {
        paths.extend(host_sensitive_paths(&home));
    }
    for path in paths {
        let protected = path.to_string_lossy().into_owned();
        if !app_config.permissions.protected_paths.contains(&protected) {
            app_config.permissions.protected_paths.push(protected);
        }
    }
}

fn host_user_home_dir() -> Option<PathBuf> {
    #[cfg(windows)]
    let candidates = [std::env::var_os("USERPROFILE"), std::env::var_os("HOME")];
    #[cfg(not(windows))]
    let candidates = [std::env::var_os("HOME"), None];

    candidates
        .into_iter()
        .flatten()
        .find(|value| !value.is_empty())
        .map(PathBuf::from)
}

fn host_sensitive_paths(home: &Path) -> Vec<PathBuf> {
    [
        ".ssh",
        ".env",
        ".env.local",
        ".env.development",
        ".env.development.local",
        ".env.test",
        ".env.test.local",
        ".env.production",
        ".env.production.local",
    ]
    .into_iter()
    .map(|name| home.join(name))
    .collect()
}

fn runtime_control_plane_paths(home: &Path) -> Vec<PathBuf> {
    [
        ".env",
        "morphz.toml",
        "models.toml",
        "active-profile",
        "managed-secrets.json",
        "managed-secret-usage.jsonl",
        "profiles",
        "edge",
    ]
    .into_iter()
    .map(|name| home.join(name))
    .collect()
}

// Keep isolation separate from tool selection. A bound Harness or a Host
// manifest supplies its own capabilities unless a profile was explicitly chosen.
fn apply_command_tools(
    tools: &mut config::ToolConfig,
    invocation: &Invocation,
    host_extensions: bool,
    policy: &morphz::runtime::RuntimeToolPolicy,
) {
    if tools.profile.is_some() || policy.context_only {
        return;
    }
    if policy.coding_eval {
        tools.profile = Some(config::ToolProfile::Mini);
        if !tools.exclude.contains("delegate") && !tools.exclude.contains("concurrency") {
            tools.include.insert("delegate".into());
        }
    } else if !host_extensions && !invocation.has_option("harness") {
        tools.profile = Some(match invocation.command_path().join(" ").as_str() {
            "" | "exec" | "resume" | "session resume" => config::ToolProfile::Mini,
            _ => config::ToolProfile::Core,
        });
    }
}

fn command_needs_llm(invocation: &Invocation) -> bool {
    matches!(
        invocation.command_path().join(" ").as_str(),
        "" | "exec"
            | "resume"
            | "serve"
            | "dashboard"
            | "setup"
            | "session resume"
            | "objective create"
            | "objective resume"
    )
}

fn command_needs_diagnostics_client(invocation: &Invocation) -> bool {
    matches!(
        invocation.command_path().join(" ").as_str(),
        "provider test" | "provider account test" | "model route test" | "model refresh"
    )
}

#[cfg_attr(not(test), allow(dead_code))]
fn build_client(
    invocation: &Invocation,
    app_config: &config::AppConfig,
    required: bool,
) -> Result<Arc<dyn Client>, AppError> {
    build_client_for_mode(
        invocation,
        app_config,
        required,
        invocation.command_path() == ["setup"],
    )
}

fn build_client_for_mode(
    invocation: &Invocation,
    app_config: &config::AppConfig,
    required: bool,
    allow_setup_fallback: bool,
) -> Result<Arc<dyn Client>, AppError> {
    if !required {
        if command_needs_diagnostics_client(invocation) {
            match morphz::provider::routing::RoutedClient::for_diagnostics(app_config) {
                Ok(client) => return Ok(Arc::new(client)),
                Err(_)
                    if invocation.command_path().join(" ") == "provider test"
                        && !app_config.providers.is_empty() =>
                {
                    return Ok(Arc::new(morphz::provider::routing::RoutedClient::empty(
                        app_config.llm.clone(),
                    )));
                }
                Err(error) => return Err(error),
            }
        }
        return Ok(Arc::new(OfflineClient));
    }
    let configured = build_configured_client(
        app_config,
        option_value(invocation, "provider"),
        option_value(invocation, "model"),
    );
    let (client, selected) = match configured {
        Ok(configured) => configured,
        Err(error) if allow_setup_fallback => {
            tracing::warn!(
                error = %error,
            event_code = "app.setup.inference_unavailable",
            "Current model configuration cannot run inference; Setup is starting as a configurable control plane"
            );
            return Ok(Arc::new(morphz::provider::routing::RoutedClient::empty(
                app_config.llm.clone(),
            )));
        }
        Err(error)
            if (invocation.command_path() == ["serve"]
                || invocation.command_path() == ["dashboard"])
                && app_config.provider_instances.is_empty()
                && app_config.model_routes.is_empty()
                && app_config.providers.is_empty()
                && app_config.llm.provider.is_none() =>
        {
            tracing::warn!(
                error = %error,
            event_code = "app.runtime.model_service_unconfigured",
            "No model service is configured; Runtime is starting as a configurable control plane"
            );
            return Ok(Arc::new(morphz::provider::routing::RoutedClient::empty(
                app_config.llm.clone(),
            )));
        }
        Err(error) => return Err(error),
    };
    tracing::info!(
        provider = %selected.id,
        protocol = selected.protocol.as_str(),
        model = %selected.model,
        base_url = %selected.base_url,
            event_code = "app.provider.selected",
            "Using the configured Provider"
    );
    Ok(client)
}

struct OfflineClient;

#[async_trait::async_trait]
impl Client for OfflineClient {
    async fn create_completion(
        &self,
        _messages: Vec<Message>,
        _tools: Vec<ToolDefinition>,
    ) -> Result<Response, AppError> {
        Err("该管理命令以离线 Client 启动，不能执行模型求值".into())
    }
}

async fn dispatch_runtime_command(
    invocation: Invocation,
    runtime: MorphzRuntime,
    app_config: config::AppConfig,
    default_agent_id: String,
    default_context_id: String,
    tui_mode: bool,
    mut setup_shutdown: Option<PersistentShutdown>,
) -> Result<(), AppError> {
    let command = invocation.command_path().join(" ");
    match command.as_str() {
        "" => {
            let session_future = select_or_create_console_session(
                &runtime,
                &invocation,
                &default_agent_id,
                &default_context_id,
            );
            let session = if let Some(shutdown) = setup_shutdown.as_mut() {
                tokio::select! {
                    biased;
                    signal = shutdown.recv() => exit_aborted_by_shutdown_signal(signal),
                    result = session_future => result?,
                }
            } else {
                session_future.await?
            };
            drop(setup_shutdown);
            let prompt = nonempty_prompt(invocation.prompt());
            let harness = option_value(&invocation, "harness")
                .map(parse_exact_harness_ref)
                .transpose()?;
            if tui_mode {
                morphz::tui::run(runtime, session, prompt, harness).await
            } else {
                run_interactive(
                    runtime,
                    session,
                    prompt,
                    harness,
                    app_config.orchestrator.reply_wait_notice_secs,
                )
                .await
            }
        }
        "exec" => {
            let prompt = nonempty_prompt(invocation.prompt())
                .ok_or("morphz exec 需要 PROMPT；可用 -- 强制后续参数作为提示词")?;
            let session = select_or_create_console_session(
                &runtime,
                &invocation,
                &default_agent_id,
                &default_context_id,
            )
            .await?;
            let harness = option_value(&invocation, "harness")
                .map(parse_exact_harness_ref)
                .transpose()?;
            run_once(runtime, session, prompt, harness).await
        }
        "serve" => {
            let server = Arc::new(
                Server::new_with_capacity(
                    runtime.clone(),
                    ServerDefaults {
                        agent_id: default_agent_id,
                        context_id: default_context_id,
                    },
                    app_config.server.broadcast_capacity,
                )
                .with_identity(app_config.server.identity.clone()),
            );
            server.start(&app_config.server.bind).await?;
            runtime.start().await?;
            tracing::info!(event_code = "app.server.started", bind = %app_config.server.bind, "Morphz Server started");
            let signal = shutdown_signal().await;
            server.shutdown(std::time::Duration::from_secs(5)).await;
            exit_after_shutdown_signal(signal)
        }
        "dashboard" | "setup" => {
            let setup_mode = command == "setup";
            let open_browser = !switch_enabled(&invocation, "no-open")?;
            let token = generate_dashboard_token()?;
            let browser_url = if setup_mode {
                dashboard_setup_browser_url(&app_config.server.bind, &token)?
            } else {
                dashboard_browser_url(&app_config.server.bind, &token)?
            };
            let server = Arc::new(Server::new_with_capacity(
                runtime.clone(),
                ServerDefaults {
                    agent_id: default_agent_id,
                    context_id: default_context_id,
                },
                app_config.server.broadcast_capacity,
            ));
            server
                .start_with_dashboard_token(&app_config.server.bind, Some(token))
                .await?;
            runtime.start().await?;
            println!(
                "{}: {browser_url}",
                if setup_mode { "Setup" } else { "Dashboard" }
            );
            if open_browser {
                if let Err(error) = open_dashboard_browser(&browser_url) {
                    tracing::warn!(event_code = "app.browser.open_failed", %error, "Failed to open the default browser automatically; open the displayed address manually");
                }
            }
            if setup_mode {
                tracing::info!(event_code = "app.dashboard_setup.started", bind = %app_config.server.bind, "Morphz Dashboard Setup started");
            } else {
                tracing::info!(event_code = "app.dashboard.started", bind = %app_config.server.bind, "Morphz Dashboard started");
            }
            let signal = shutdown_signal().await;
            server.shutdown(std::time::Duration::from_secs(5)).await;
            exit_after_shutdown_signal(signal)
        }
        "edge pairing-code" => create_edge_pairing_code(&runtime, &invocation).await,
        "edge nodes" => list_edge_nodes(&runtime, &invocation).await,
        "edge revoke" => revoke_edge_node(&runtime, &invocation).await,
        "target" | "target list" => list_execution_targets(&runtime, &invocation).await,
        "target show" => show_execution_target(&runtime, &invocation).await,
        "target enable" => {
            mutate_execution_target(&runtime, &invocation, ExecutionTargetStatus::Online).await
        }
        "target disable" => {
            mutate_execution_target(&runtime, &invocation, ExecutionTargetStatus::Disabled).await
        }
        "target authorize" => authorize_execution_target(&runtime, &invocation).await,
        "target authorizations" => {
            list_execution_target_authorizations(&runtime, &invocation).await
        }
        "target revoke-authorization" => {
            revoke_execution_target_authorization(&runtime, &invocation).await
        }
        "lease" | "lease list" => list_capability_leases(&runtime, &invocation).await,
        "lease revoke" => revoke_capability_lease(&runtime, &invocation).await,
        "execution" | "execution list" => list_execution_jobs(&runtime, &invocation).await,
        "execution show" => show_execution_job(&runtime, &invocation).await,
        "execution output" => show_execution_job_output(&runtime, &invocation).await,
        "execution cancel" => cancel_execution_job(&runtime, &invocation).await,
        "provider" | "provider list" => list_providers(&app_config, &invocation),
        "provider test" => test_provider(&runtime, &app_config, &invocation).await,
        "provider show" => show_provider_instance(&runtime, &invocation).await,
        "provider set" => set_provider_instance(&runtime, &invocation).await,
        "provider account" | "provider account list" => {
            list_provider_accounts(&runtime, &invocation).await
        }
        "provider account login" => {
            start_provider_account_login(&runtime, &app_config, &invocation).await
        }
        "provider account complete" => complete_provider_account_login(&runtime, &invocation).await,
        "provider account logout" => logout_provider_account(&runtime, &invocation).await,
        "provider account set" => set_provider_account(&runtime, &invocation).await,
        "provider account enable" => {
            mutate_provider_account(&runtime, &invocation, ProviderAccountControlAction::Enable)
                .await
        }
        "provider account disable" => {
            mutate_provider_account(&runtime, &invocation, ProviderAccountControlAction::Disable)
                .await
        }
        "provider account test" => test_provider_account(&runtime, &invocation).await,
        "model" | "model list" => list_models(&app_config, &invocation).await,
        "model refresh" => refresh_model_catalog(&runtime, &invocation).await,
        "model use" => use_model(&app_config, &invocation),
        "model route" | "model route list" => list_model_routes(&runtime, &invocation).await,
        "model route show" => show_model_route(&runtime, &invocation).await,
        "model route set" => set_model_route(&runtime, &invocation).await,
        "model route test" => test_model_route(&runtime, &invocation).await,
        "profile" | "profile list" => list_profiles(&invocation),
        "profile show" => show_profile(&invocation),
        "profile use" => use_profile(&invocation),
        "resume" | "session resume" => {
            let session_future = resolve_resumed_session(&runtime, &invocation);
            let (session, prompt) = if let Some(shutdown) = setup_shutdown.as_mut() {
                tokio::select! {
                    biased;
                    signal = shutdown.recv() => exit_aborted_by_shutdown_signal(signal),
                    result = session_future => result?,
                }
            } else {
                session_future.await?
            };
            drop(setup_shutdown);
            let harness = option_value(&invocation, "harness")
                .map(parse_exact_harness_ref)
                .transpose()?;
            if tui_mode {
                morphz::tui::run(runtime, session, nonempty_prompt(prompt), harness).await
            } else {
                run_interactive(
                    runtime,
                    session,
                    nonempty_prompt(prompt),
                    harness,
                    app_config.orchestrator.reply_wait_notice_secs,
                )
                .await
            }
        }
        "context" | "context list" => list_contexts(&runtime, &invocation).await,
        "context show" => show_context(&runtime, &invocation, &default_context_id, false).await,
        "context status" => show_context(&runtime, &invocation, &default_context_id, true).await,
        "context audit" => audit_context(&runtime, &invocation, &default_context_id).await,
        "context recall-index" | "context recall-index inspect" => {
            inspect_recall_index(&runtime, &invocation, &default_context_id).await
        }
        "context recall-index rebuild" => {
            rebuild_recall_index(&runtime, &invocation, &default_context_id).await
        }
        "context recall search" => {
            search_context_recall(&runtime, &invocation, &default_context_id).await
        }
        "context recall frame" => {
            recall_context_frame(&runtime, &invocation, &default_context_id).await
        }
        "scheduler" | "scheduler show" => {
            show_scheduler(&runtime, &invocation, &default_context_id).await
        }
        "scheduler thread show" => {
            show_scheduler_thread(&runtime, &invocation, &default_context_id).await
        }
        "scheduler thread pause" => {
            control_scheduler_thread(
                &runtime,
                &invocation,
                &default_context_id,
                ThreadControlAction::Pause,
            )
            .await
        }
        "scheduler thread resume" => {
            control_scheduler_thread(
                &runtime,
                &invocation,
                &default_context_id,
                ThreadControlAction::Resume,
            )
            .await
        }
        "scheduler thread cancel" => {
            control_scheduler_thread(
                &runtime,
                &invocation,
                &default_context_id,
                ThreadControlAction::Cancel,
            )
            .await
        }
        "scheduler thread supersede" => {
            supersede_scheduler_thread(&runtime, &invocation, &default_context_id).await
        }
        "session" | "session list" => list_sessions(&runtime, &invocation).await,
        "session show" => show_session(&runtime, &invocation).await,
        "session create" => {
            create_session_command(
                &runtime,
                &invocation,
                &default_agent_id,
                &default_context_id,
            )
            .await
        }
        "agent" | "agent list" => list_agents(&runtime, &invocation).await,
        "agent show" => show_agent(&runtime, &invocation, &default_agent_id).await,
        "agent create" => create_agent_command(&runtime, &invocation).await,
        "harness" | "harness list" => list_harnesses(&runtime, &invocation),
        "harness show" => show_harness(&runtime, &invocation),
        "harness install" => install_harness(&runtime, &invocation).await,
        "objective" | "objective list" => {
            list_objectives(&runtime, &invocation, &default_context_id).await
        }
        "objective show" => show_objective(&runtime, &invocation).await,
        "objective create" => {
            create_objective_command(&runtime, &invocation, &default_context_id).await
        }
        "objective edit" => edit_objective_command(&runtime, &invocation).await,
        "objective pause" => pause_objective_command(&runtime, &invocation).await,
        "objective resume" => resume_objective_command(&runtime, &invocation).await,
        "objective cancel" => cancel_objective_command(&runtime, &invocation).await,
        "trajectory export" => export_agent_trajectory(&runtime, &invocation).await,
        "trajectory verify" => verify_agent_trajectory(&runtime, &invocation),
        "trajectory episode" => derive_training_episode_command(&runtime, &invocation),
        "job" | "job list" => list_jobs(&runtime, &invocation).await,
        "job cancel" => cancel_job(&runtime, &invocation).await,
        "doctor" => doctor(&runtime, &app_config, &invocation).await,
        command => Err(format!("命令尚未实现: {command}").into()),
    }
}

async fn export_agent_trajectory(
    runtime: &MorphzRuntime,
    invocation: &Invocation,
) -> Result<(), AppError> {
    let context_id = option_value(invocation, "context-id")
        .ok_or("morphz trajectory export 缺少 --context-id")?;
    let max_events = match option_value(invocation, "max-events") {
        Some(raw) => raw
            .parse::<usize>()
            .map_err(|error| format!("--max-events 无效: {error}"))?,
        None => morphz::trajectory::DEFAULT_TRAJECTORY_MAX_EVENTS,
    };
    let max_bytes = match option_value(invocation, "max-bytes") {
        Some(raw) => raw
            .parse::<usize>()
            .map_err(|error| format!("--max-bytes 无效: {error}"))?,
        None => morphz::trajectory::DEFAULT_TRAJECTORY_MAX_BYTES,
    };
    let cursor = option_value(invocation, "cursor").map(str::to_string);
    let profile = option_value(invocation, "trajectory-profile")
        .unwrap_or("AT-Core")
        .to_string();
    let allow_training = switch_enabled(invocation, "allow-training")?;
    if allow_training && profile != "AT-Training" {
        return Err("--allow-training 只允许与 --trajectory-profile=AT-Training 一起使用".into());
    }
    let sdk = MorphzSdk::new(runtime.clone());
    let bundle = sdk
        .export_agent_trajectory(TrajectoryExportRequest {
            context_id: context_id.to_string(),
            objective_id: option_value(invocation, "objective-id").map(str::to_string),
            max_events,
            max_bytes,
            cursor,
            profiles: vec![profile],
            include_payloads: true,
            include_user_content: switch_enabled(invocation, "include-user-content")?,
            rights: TrajectoryRights {
                training: allow_training,
                ..TrajectoryRights::default()
            },
            ..TrajectoryExportRequest::default()
        })
        .await?;
    let json = serde_json::to_string_pretty(&bundle)?;
    if let Some(path) = option_value(invocation, "output") {
        std::fs::write(path, format!("{json}\n"))?;
        println!("{}", path);
    } else {
        println!("{json}");
    }
    Ok(())
}

fn verify_agent_trajectory(
    runtime: &MorphzRuntime,
    invocation: &Invocation,
) -> Result<(), AppError> {
    let path = invocation
        .prompt_args()
        .first()
        .ok_or("morphz trajectory verify 需要 FILE")?;
    let bytes = std::fs::read(path)?;
    let bundle: AgentTrajectoryBundle = serde_json::from_slice(&bytes)?;
    let report = MorphzSdk::new(runtime.clone()).verify_agent_trajectory(&bundle);
    println!("{}", serde_json::to_string_pretty(&report)?);
    if !report.valid {
        return Err("Agent Trajectory Bundle 校验失败".into());
    }
    Ok(())
}

fn derive_training_episode_command(
    runtime: &MorphzRuntime,
    invocation: &Invocation,
) -> Result<(), AppError> {
    let path = invocation
        .prompt_args()
        .first()
        .ok_or("morphz trajectory episode 需要 FILE")?;
    let bytes = std::fs::read(path)?;
    let bundle: AgentTrajectoryBundle = serde_json::from_slice(&bytes)?;
    let sdk = MorphzSdk::new(runtime.clone());
    let verification = sdk.verify_agent_trajectory(&bundle);
    if !verification.valid {
        return Err(format!(
            "Agent Trajectory Bundle 校验失败: {}",
            verification.errors.join("; ")
        )
        .into());
    }
    let episode = sdk.derive_training_episode(&bundle)?;
    let json = serde_json::to_string_pretty(&episode)?;
    if let Some(output) = option_value(invocation, "output") {
        std::fs::write(output, format!("{json}\n"))?;
        println!("{}", output);
    } else {
        println!("{json}");
    }
    Ok(())
}

async fn create_edge_pairing_code(
    runtime: &MorphzRuntime,
    invocation: &Invocation,
) -> Result<(), AppError> {
    let ttl = option_value(invocation, "ttl")
        .map(str::parse::<u64>)
        .transpose()?
        .unwrap_or(300);
    let sdk = MorphzSdk::new(runtime.clone());
    let principal = sdk.default_principal();
    let pairing = sdk
        .create_node_pairing_code(
            &principal.principal_id,
            CreateNodePairingCodeCommand {
                expires_in_seconds: ttl,
            },
        )
        .await?;
    if json_output(invocation) {
        println!("{}", serde_json::to_string_pretty(&pairing)?);
    } else {
        println!(
            "Pairing code: {}\nExpires at: {}",
            pairing.code,
            morphz::local_time::format_utc_for_local(pairing.expires_at)
        );
    }
    Ok(())
}

async fn list_edge_nodes(runtime: &MorphzRuntime, invocation: &Invocation) -> Result<(), AppError> {
    let sdk = MorphzSdk::new(runtime.clone());
    let principal = sdk.default_principal();
    let nodes = sdk.list_execution_nodes(&principal.principal_id).await?;
    if json_output(invocation) {
        println!("{}", serde_json::to_string_pretty(&nodes)?);
    } else if nodes.is_empty() {
        println!("No Execution Nodes.");
    } else {
        for node in nodes {
            println!(
                "{}\t{}\t{}\tr{}\t{}\t{}",
                node.id,
                node.name,
                node.status.as_str(),
                node.revision,
                node.platform.as_deref().unwrap_or("—"),
                node.capabilities.join(",")
            );
        }
    }
    Ok(())
}

async fn revoke_edge_node(
    runtime: &MorphzRuntime,
    invocation: &Invocation,
) -> Result<(), AppError> {
    let node_id = invocation
        .prompt_args()
        .first()
        .ok_or("edge revoke 缺少 NODE_ID")?;
    let sdk = MorphzSdk::new(runtime.clone());
    let principal = sdk.default_principal();
    let node = sdk
        .revoke_execution_node(
            &principal.principal_id,
            node_id,
            required_revision(invocation)?,
        )
        .await?;
    println!("{}", serde_json::to_string_pretty(&node)?);
    Ok(())
}

fn required_revision(invocation: &Invocation) -> Result<u64, AppError> {
    option_value(invocation, "revision")
        .ok_or_else(|| "缺少 --revision".into())
        .and_then(|value| value.parse::<u64>().map_err(Into::into))
}

async fn list_execution_targets(
    runtime: &MorphzRuntime,
    invocation: &Invocation,
) -> Result<(), AppError> {
    let sdk = MorphzSdk::new(runtime.clone());
    let principal = sdk.default_principal();
    let targets = sdk.list_execution_targets(&principal.principal_id).await?;
    if json_output(invocation) {
        println!("{}", serde_json::to_string_pretty(&targets)?);
    } else if targets.is_empty() {
        println!("No Execution Targets.");
    } else {
        for target in targets {
            println!(
                "{}\t{}\t{}\t{}\tr{}\t{}",
                target.id,
                target.name,
                target.kind.as_str(),
                target.status.as_str(),
                target.revision,
                target.capabilities.join(",")
            );
        }
    }
    Ok(())
}

async fn show_execution_target(
    runtime: &MorphzRuntime,
    invocation: &Invocation,
) -> Result<(), AppError> {
    let target_id = invocation
        .prompt_args()
        .first()
        .ok_or("target show 缺少 TARGET_ID")?;
    let sdk = MorphzSdk::new(runtime.clone());
    let principal = sdk.default_principal();
    let target = sdk
        .inspect_execution_target(&principal.principal_id, target_id)
        .await?;
    println!("{}", serde_json::to_string_pretty(&target)?);
    Ok(())
}

async fn mutate_execution_target(
    runtime: &MorphzRuntime,
    invocation: &Invocation,
    status: ExecutionTargetStatus,
) -> Result<(), AppError> {
    let target_id = invocation
        .prompt_args()
        .first()
        .ok_or("target enable/disable 缺少 TARGET_ID")?;
    let sdk = MorphzSdk::new(runtime.clone());
    let principal = sdk.default_principal();
    let target = sdk
        .set_execution_target_status(
            &principal.principal_id,
            target_id,
            required_revision(invocation)?,
            status,
        )
        .await?;
    println!("{}", serde_json::to_string_pretty(&target)?);
    Ok(())
}

async fn authorize_execution_target(
    runtime: &MorphzRuntime,
    invocation: &Invocation,
) -> Result<(), AppError> {
    let target_id = invocation
        .prompt_args()
        .first()
        .ok_or("target authorize 缺少 TARGET_ID")?
        .to_string();
    let scope = match option_value(invocation, "scope") {
        Some("agent") => ExecutionTargetAuthorizationScope::Agent,
        Some("context") => ExecutionTargetAuthorizationScope::Context,
        Some("thread") => ExecutionTargetAuthorizationScope::Thread,
        _ => return Err("--scope 必须是 agent、context 或 thread".into()),
    };
    let scope_id = option_value(invocation, "scope-id")
        .ok_or("target authorize 缺少 --scope-id")?
        .to_string();
    let sdk = MorphzSdk::new(runtime.clone());
    let principal = sdk.default_principal();
    let authorization = sdk
        .authorize_execution_target(
            &principal.principal_id,
            AuthorizeExecutionTargetCommand {
                target_id,
                scope,
                scope_id,
            },
        )
        .await?;
    println!("{}", serde_json::to_string_pretty(&authorization)?);
    Ok(())
}

async fn list_execution_target_authorizations(
    runtime: &MorphzRuntime,
    invocation: &Invocation,
) -> Result<(), AppError> {
    let sdk = MorphzSdk::new(runtime.clone());
    let principal = sdk.default_principal();
    let authorizations = sdk
        .list_execution_target_authorizations(
            &principal.principal_id,
            invocation.prompt_args().first().cloned(),
            false,
        )
        .await?;
    println!("{}", serde_json::to_string_pretty(&authorizations)?);
    Ok(())
}

async fn revoke_execution_target_authorization(
    runtime: &MorphzRuntime,
    invocation: &Invocation,
) -> Result<(), AppError> {
    let authorization_id = invocation
        .prompt_args()
        .first()
        .ok_or("target revoke-authorization 缺少 AUTHORIZATION_ID")?;
    let reason = option_value(invocation, "reason").unwrap_or("CLI revoke");
    let sdk = MorphzSdk::new(runtime.clone());
    let principal = sdk.default_principal();
    let authorization = sdk
        .revoke_execution_target_authorization(
            &principal.principal_id,
            authorization_id,
            required_revision(invocation)?,
            reason,
        )
        .await?;
    println!("{}", serde_json::to_string_pretty(&authorization)?);
    Ok(())
}

async fn list_capability_leases(
    runtime: &MorphzRuntime,
    invocation: &Invocation,
) -> Result<(), AppError> {
    let sdk = MorphzSdk::new(runtime.clone());
    let principal = sdk.default_principal();
    let leases = sdk
        .list_capability_leases(
            &principal.principal_id,
            option_value(invocation, "thread-id").map(str::to_string),
            option_value(invocation, "target-id").map(str::to_string),
            true,
            option_value(invocation, "cursor").map(str::to_owned),
            option_value(invocation, "limit")
                .map(str::parse)
                .transpose()?
                .unwrap_or(50),
        )
        .await?;
    println!("{}", serde_json::to_string_pretty(&leases)?);
    Ok(())
}

async fn revoke_capability_lease(
    runtime: &MorphzRuntime,
    invocation: &Invocation,
) -> Result<(), AppError> {
    let lease_id = invocation
        .prompt_args()
        .first()
        .ok_or("lease revoke 缺少 LEASE_ID")?;
    let reason = option_value(invocation, "reason").unwrap_or("CLI revoke");
    let sdk = MorphzSdk::new(runtime.clone());
    let principal = sdk.default_principal();
    let lease = sdk
        .revoke_capability_lease(
            &principal.principal_id,
            lease_id,
            required_revision(invocation)?,
            reason,
        )
        .await?;
    println!("{}", serde_json::to_string_pretty(&lease)?);
    Ok(())
}

async fn list_execution_jobs(
    runtime: &MorphzRuntime,
    invocation: &Invocation,
) -> Result<(), AppError> {
    let sdk = MorphzSdk::new(runtime.clone());
    let principal = sdk.default_principal();
    let jobs = sdk
        .list_execution_jobs(
            &principal.principal_id,
            ExecutionJobQuery {
                context_id: option_value(invocation, "context-id").map(str::to_string),
                thread_id: option_value(invocation, "thread-id").map(str::to_string),
                target_id: option_value(invocation, "target-id").map(str::to_string),
                include_terminal: switch_enabled(invocation, "include-terminal")?,
                newest_first: true,
                cursor: option_value(invocation, "cursor").map(str::to_owned),
                limit: option_value(invocation, "limit")
                    .map(str::parse::<usize>)
                    .transpose()?,
                ..ExecutionJobQuery::default()
            },
        )
        .await?;
    if json_output(invocation) {
        println!("{}", serde_json::to_string_pretty(&jobs)?);
    } else if jobs.items.is_empty() {
        println!("No Execution Jobs.");
    } else {
        for job in &jobs.items {
            println!(
                "{}\t{}\t{}\t{}\t{}\tr{}",
                job.id,
                job.status.as_str(),
                job.tool_name,
                job.target_id,
                job.thread_id,
                job.revision
            );
        }
    }
    if !json_output(invocation) {
        if let Some(cursor) = jobs.next_cursor {
            println!("next_cursor={cursor}");
        }
    }
    Ok(())
}

async fn show_execution_job(
    runtime: &MorphzRuntime,
    invocation: &Invocation,
) -> Result<(), AppError> {
    let job_id = invocation
        .prompt_args()
        .first()
        .ok_or("execution show 缺少 JOB_ID")?;
    let sdk = MorphzSdk::new(runtime.clone());
    let principal = sdk.default_principal();
    let job = sdk
        .inspect_execution_job(&principal.principal_id, job_id)
        .await?;
    println!("{}", serde_json::to_string_pretty(&job)?);
    Ok(())
}

async fn show_execution_job_output(
    runtime: &MorphzRuntime,
    invocation: &Invocation,
) -> Result<(), AppError> {
    let job_id = invocation
        .prompt_args()
        .first()
        .ok_or("execution output 缺少 JOB_ID")?;
    let sdk = MorphzSdk::new(runtime.clone());
    let principal = sdk.default_principal();
    // Output inherits the parent Job's Principal authority.
    sdk.inspect_execution_job(&principal.principal_id, job_id)
        .await?;
    let after = option_value(invocation, "after")
        .map(str::parse::<u64>)
        .transpose()?
        .unwrap_or(0);
    let limit = option_value(invocation, "limit")
        .map(str::parse::<usize>)
        .transpose()?
        .unwrap_or(200)
        .clamp(1, 1_000);
    let chunks = sdk.list_edge_command_output(job_id, after, limit).await?;
    if json_output(invocation) {
        println!("{}", serde_json::to_string_pretty(&chunks)?);
    } else {
        for chunk in chunks {
            print!("{}", chunk.text);
        }
        std::io::stdout().flush()?;
    }
    Ok(())
}

async fn cancel_execution_job(
    runtime: &MorphzRuntime,
    invocation: &Invocation,
) -> Result<(), AppError> {
    let job_id = invocation
        .prompt_args()
        .first()
        .ok_or("execution cancel 缺少 JOB_ID")?;
    let sdk = MorphzSdk::new(runtime.clone());
    let principal = sdk.default_principal();
    let job = sdk
        .cancel_execution_job(
            &principal.principal_id,
            job_id,
            required_revision(invocation)?,
            option_value(invocation, "reason"),
        )
        .await?;
    println!("{}", serde_json::to_string_pretty(&job)?);
    Ok(())
}

fn resolve_route_entry<'a>(
    app_config: &'a config::AppConfig,
    alias: &str,
) -> Option<(&'a str, &'a config::ModelRouteConfig)> {
    let trimmed = alias.trim();
    if trimmed.is_empty() {
        return None;
    }
    app_config
        .model_routes
        .get_key_value(trimmed)
        .map(|(id, route)| (id.as_str(), route))
        .or_else(|| {
            app_config
                .model_routes
                .iter()
                .find(|(_, route)| route.aliases.iter().any(|candidate| candidate == trimmed))
                .map(|(id, route)| (id.as_str(), route))
        })
}

fn selected_provider_id<'a>(
    app_config: &'a config::AppConfig,
    invocation: &'a Invocation,
) -> Result<&'a str, AppError> {
    option_value(invocation, "provider")
        .or_else(|| invocation.prompt_args().first().map(String::as_str))
        .or(app_config.llm.provider.as_deref())
        .or_else(|| {
            resolve_route_entry(app_config, &app_config.llm.model)
                .and_then(|(_, route)| route.candidates.first())
                .map(|candidate| candidate.provider.as_str())
        })
        .or_else(|| {
            (app_config.provider_instances.len() == 1)
                .then(|| {
                    app_config
                        .provider_instances
                        .keys()
                        .next()
                        .map(String::as_str)
                })
                .flatten()
        })
        .or_else(|| {
            (app_config.providers.len() == 1)
                .then(|| app_config.providers.keys().next().map(String::as_str))
                .flatten()
        })
        .ok_or_else(|| "尚未选择 Provider；请先运行 `morphz setup`".into())
}

fn list_providers(app_config: &config::AppConfig, invocation: &Invocation) -> Result<(), AppError> {
    let mut providers = morphz::provider::builtin_provider_catalog()
        .into_iter()
        .map(|(id, provider)| (id, (provider, false)))
        .collect::<std::collections::BTreeMap<_, _>>();
    for (id, provider) in &app_config.providers {
        providers.insert(id.clone(), (provider.clone(), true));
    }
    if json_output(invocation) {
        let rows = providers
            .iter()
            .map(|(id, (provider, configured))| {
                serde_json::json!({
                    "id": id,
                    "protocol": provider.protocol.as_str(),
                    "base_url": provider.base_url,
                    "credential": provider.credential,
                    "configured": configured,
                    "selected": app_config.llm.provider.as_deref() == Some(id),
                })
            })
            .collect::<Vec<_>>();
        println!("{}", serde_json::to_string_pretty(&rows)?);
    } else {
        for (id, (provider, configured)) in providers {
            let selected = if app_config.llm.provider.as_deref() == Some(id.as_str()) {
                "*"
            } else {
                " "
            };
            println!(
                "{selected} {id}\t{}\t{}\t{}",
                provider.protocol.as_str(),
                provider.base_url,
                if configured { "configured" } else { "catalog" }
            );
        }
        if app_config.providers.is_empty() {
            println!("尚未配置 Provider；运行 `morphz setup` 从 Catalog 开始配置。");
        }
    }
    Ok(())
}

fn account_probe_health_rank(
    snapshot: &morphz::provider::control::ProviderControlSnapshot,
    account_id: &str,
) -> u8 {
    let Some(account) = snapshot.auth_accounts.get(account_id) else {
        return 3;
    };
    let status = account.state.as_ref().map(|state| state.status);
    if !account.effective_enabled
        || status.is_some_and(|status| {
            matches!(
                status,
                morphz::memory::ProviderAccountStatus::Disabled
                    | morphz::memory::ProviderAccountStatus::Revoked
                    | morphz::memory::ProviderAccountStatus::Refreshing
            )
        })
    {
        return 3;
    }
    if status == Some(morphz::memory::ProviderAccountStatus::Invalid)
        || (account.oauth && !account.authenticated)
    {
        return 2;
    }
    0
}

fn select_provider_test_account(
    snapshot: &morphz::provider::control::ProviderControlSnapshot,
    provider_id: &str,
    candidate: &morphz::config::ModelRouteCandidateConfig,
) -> (u8, Option<String>) {
    if let Some(account_id) = candidate.account.as_deref() {
        return (
            account_probe_health_rank(snapshot, account_id),
            Some(account_id.to_string()),
        );
    }
    let Some(provider) = snapshot.provider_instances.get(provider_id) else {
        return (3, None);
    };
    provider
        .accounts
        .iter()
        .enumerate()
        .map(|(index, account_id)| {
            (
                account_probe_health_rank(snapshot, account_id),
                index,
                account_id.as_str(),
            )
        })
        .min_by_key(|(rank, index, _)| (*rank, *index))
        .map(|(rank, _, account_id)| (rank, Some(account_id.to_string())))
        .unwrap_or((3, None))
}

fn select_provider_test_target(
    snapshot: &morphz::provider::control::ProviderControlSnapshot,
    provider_id: &str,
    preferred_model: &str,
) -> Result<(String, Option<String>), AppError> {
    let preferred_route = preferred_model.trim();
    fn find_best_candidate(
        route: &morphz::config::ModelRouteConfig,
        snapshot: &morphz::provider::control::ProviderControlSnapshot,
        provider_id: &str,
    ) -> Option<(u8, u32, Option<String>)> {
        route
            .candidates
            .iter()
            .filter(|c| c.provider == provider_id)
            .map(|c| {
                let (rank, account) = select_provider_test_account(snapshot, provider_id, c);
                (rank, c.priority, account)
            })
            .min_by_key(|(rank, priority, _)| (*rank, *priority))
    }
    let selected_route = (!preferred_route.is_empty())
        .then(|| {
            snapshot
                .model_routes
                .get_key_value(preferred_route)
                .or_else(|| {
                    snapshot.model_routes.iter().find(|(_, route)| {
                        route.aliases.iter().any(|alias| alias == preferred_route)
                    })
                })
                .and_then(|(id, route)| {
                    find_best_candidate(route, snapshot, provider_id)
                        .map(|(_, _, account)| (id.clone(), account))
                })
        })
        .flatten()
        .or_else(|| {
            snapshot
                .model_routes
                .iter()
                .filter_map(|(id, route)| {
                    find_best_candidate(route, snapshot, provider_id)
                        .map(|(rank, priority, account)| (rank, priority, id.as_str(), account))
                })
                .min_by(|(r1, p1, id1, _), (r2, p2, id2, _)| {
                    (*r1, *p1, *id1).cmp(&(*r2, *p2, *id2))
                })
                .map(|(_, _, id, account)| (id.to_string(), account))
        });
    selected_route.ok_or_else(|| {
        format!(
            "Provider '{provider_id}' 没有绑定 Model Route，请运行 `morphz model route test MODEL`"
        )
        .into()
    })
}

async fn test_provider(
    runtime: &MorphzRuntime,
    app_config: &config::AppConfig,
    invocation: &Invocation,
) -> Result<(), AppError> {
    let provider_id = selected_provider_id(app_config, invocation)?;
    let sdk = MorphzSdk::new(runtime.clone());
    let snapshot = sdk.provider_control_snapshot().await?;
    if snapshot.provider_instances.contains_key(provider_id) {
        let model_hint = option_value(invocation, "model").unwrap_or(&app_config.llm.model);
        match select_provider_test_target(&snapshot, provider_id, model_hint) {
            Ok((route_id, pinned_account)) => {
                let diagnostic = sdk
                    .diagnose_model_route(&route_id, pinned_account.as_deref())
                    .await?;
                print_model_route_diagnostic(invocation, &diagnostic)?;
                return Ok(());
            }
            Err(err) if !app_config.providers.contains_key(provider_id) => return Err(err),
            Err(_) => {}
        }
    }
    if let Some(legacy_provider) = app_config.providers.get(provider_id) {
        let probe_model = option_value(invocation, "model")
            .map(str::trim)
            .filter(|m| !m.is_empty())
            .or_else(|| {
                let trimmed = app_config.llm.model.trim();
                (!trimmed.is_empty()
                    && (legacy_provider.models.is_empty()
                        || legacy_provider.models.contains_key(trimmed)))
                .then_some(trimmed)
            })
            .or_else(|| legacy_provider.models.keys().next().map(String::as_str))
            .or_else(|| {
                let trimmed = app_config.llm.model.trim();
                (!trimmed.is_empty()).then_some(trimmed)
            });
        let probe = probe_provider(app_config, provider_id, probe_model).await?;
        if json_output(invocation) {
            println!("{}", serde_json::to_string_pretty(&probe)?);
        } else {
            println!(
                "Provider '{}' 测试完成：protocol={}，models={}，当前模型可用={}，流式正文={}，工具调用={}",
                probe.provider,
                probe.protocol,
                probe.models_discovered,
                probe
                    .selected_model_available
                    .map(|value| value.to_string())
                    .unwrap_or_else(|| "unknown".to_string()),
                probe.completion_stream_verified,
                probe.tool_call_verified,
            );
            if let Some(error) = &probe.catalog_error {
                println!("模型目录不可用（不影响已通过的请求握手）：{error}");
            }
        }
        return Ok(());
    }
    Err(format!("Provider '{provider_id}' is not defined").into())
}

async fn list_provider_accounts(
    runtime: &MorphzRuntime,
    invocation: &Invocation,
) -> Result<(), AppError> {
    let snapshot = MorphzSdk::new(runtime.clone())
        .provider_control_snapshot()
        .await?;
    if json_output(invocation) {
        println!("{}", serde_json::to_string_pretty(&snapshot.auth_accounts)?);
        return Ok(());
    }
    if snapshot.auth_accounts.is_empty() {
        println!("尚未配置账号。请在 ~/.morphz/morphz.toml 的 [accounts] 中添加账号。");
        return Ok(());
    }
    for (account_id, account) in snapshot.auth_accounts {
        let status = account
            .state
            .as_ref()
            .map(|state| format!("{:?}", state.status).to_ascii_lowercase())
            .unwrap_or_else(|| {
                if account.effective_enabled {
                    "ready".to_string()
                } else {
                    "disabled".to_string()
                }
            });
        let auth = if account.oauth {
            if account.authenticated {
                "oauth:authenticated"
            } else {
                "oauth:login-required"
            }
        } else {
            account.config.auth_adapter.as_str()
        };
        let revision = account
            .state
            .as_ref()
            .map(|state| state.revision.to_string())
            .unwrap_or_else(|| "-".to_string());
        println!(
            "{account_id}\tprovider={}\tauth={}\tstatus={}\trevision={}",
            account.config.provider.as_deref().unwrap_or("-"),
            auth,
            status,
            revision
        );
    }
    Ok(())
}

async fn show_provider_instance(
    runtime: &MorphzRuntime,
    invocation: &Invocation,
) -> Result<(), AppError> {
    let provider_id = invocation
        .prompt_args()
        .first()
        .ok_or("用法: morphz provider show PROVIDER")?;
    let snapshot = MorphzSdk::new(runtime.clone())
        .provider_control_snapshot()
        .await?;
    let provider = snapshot
        .provider_instances
        .get(provider_id)
        .ok_or_else(|| format!("Provider Instance '{provider_id}' 不存在"))?;
    println!("{}", toml::to_string_pretty(provider)?);
    Ok(())
}

async fn set_provider_instance(
    runtime: &MorphzRuntime,
    invocation: &Invocation,
) -> Result<(), AppError> {
    let args = invocation.prompt_args();
    let provider_id = args
        .first()
        .ok_or("用法: morphz provider set PROVIDER FILE")?;
    let file = args
        .get(1)
        .ok_or("用法: morphz provider set PROVIDER FILE")?;
    let provider: config::ProviderInstanceConfig = read_toml_object(Path::new(file))?;
    let path = config::managed_model_config_path()?;
    let receipt = MorphzSdk::new(runtime.clone())
        .put_provider_instance_config(&path, provider_id, provider)
        .await?;
    print_provider_catalog_receipt(invocation, &receipt)?;
    Ok(())
}

async fn set_provider_account(
    runtime: &MorphzRuntime,
    invocation: &Invocation,
) -> Result<(), AppError> {
    let args = invocation.prompt_args();
    let account_id = args
        .first()
        .ok_or("用法: morphz provider account set ACCOUNT FILE")?;
    let file = args
        .get(1)
        .ok_or("用法: morphz provider account set ACCOUNT FILE")?;
    let account: config::AuthAccountConfig = read_toml_object(Path::new(file))?;
    let path = config::managed_model_config_path()?;
    let receipt = MorphzSdk::new(runtime.clone())
        .put_auth_account_config(&path, account_id, account)
        .await?;
    print_provider_catalog_receipt(invocation, &receipt)?;
    Ok(())
}

async fn list_model_routes(
    runtime: &MorphzRuntime,
    invocation: &Invocation,
) -> Result<(), AppError> {
    let snapshot = MorphzSdk::new(runtime.clone())
        .provider_control_snapshot()
        .await?;
    if json_output(invocation) {
        println!("{}", serde_json::to_string_pretty(&snapshot.model_routes)?);
    } else {
        for (route_id, route) in snapshot.model_routes {
            println!(
                "{route_id}\taliases={}\ttargets={}\tstickiness={:?}\tstrategy={:?}\tfallback={}",
                route.aliases.join(","),
                route.candidates.len(),
                route.affinity,
                route.selection,
                route.fallback
            );
        }
    }
    Ok(())
}

async fn show_model_route(
    runtime: &MorphzRuntime,
    invocation: &Invocation,
) -> Result<(), AppError> {
    let route_id = invocation
        .prompt_args()
        .first()
        .ok_or("用法: morphz model route show ROUTE")?;
    let snapshot = MorphzSdk::new(runtime.clone())
        .provider_control_snapshot()
        .await?;
    let route = snapshot
        .model_routes
        .get(route_id)
        .ok_or_else(|| format!("Model Route '{route_id}' 不存在"))?;
    println!("{}", toml::to_string_pretty(route)?);
    Ok(())
}

async fn set_model_route(runtime: &MorphzRuntime, invocation: &Invocation) -> Result<(), AppError> {
    let args = invocation.prompt_args();
    let route_id = args
        .first()
        .ok_or("用法: morphz model route set ROUTE FILE")?;
    let file = args
        .get(1)
        .ok_or("用法: morphz model route set ROUTE FILE")?;
    let route: config::ModelRouteConfig = read_toml_object(Path::new(file))?;
    let path = config::managed_model_config_path()?;
    let receipt = MorphzSdk::new(runtime.clone())
        .put_model_route_config(&path, route_id, route)
        .await?;
    print_provider_catalog_receipt(invocation, &receipt)?;
    Ok(())
}

fn read_toml_object<T>(path: &Path) -> Result<T, AppError>
where
    T: serde::de::DeserializeOwned,
{
    let content = std::fs::read_to_string(path)?;
    Ok(toml::from_str(&content)?)
}

fn print_provider_catalog_receipt(
    invocation: &Invocation,
    receipt: &morphz::provider::control::ProviderCatalogMutationReceipt,
) -> Result<(), AppError> {
    if json_output(invocation) {
        println!("{}", serde_json::to_string_pretty(receipt)?);
    } else {
        println!(
            "已保存 {:?} '{}' 到 {}。静态目录将在 Runtime 重启后生效。",
            receipt.kind, receipt.id, receipt.managed_config_path
        );
    }
    Ok(())
}

async fn start_provider_account_login(
    runtime: &MorphzRuntime,
    app_config: &config::AppConfig,
    invocation: &Invocation,
) -> Result<(), AppError> {
    let account_id = invocation
        .prompt_args()
        .first()
        .ok_or("用法: morphz provider account login ACCOUNT")?;
    start_provider_account_login_for(
        runtime,
        account_id,
        json_output(invocation),
        app_config.ui.language.resolve(),
        None,
    )
    .await
}

fn print_oauth_login_success(
    account: &morphz::provider::auth::OAuthAccountMetadata,
    locale: Locale,
) {
    println!(
        "{}",
        if locale.is_chinese() {
            format!(
                "OAuth 登录成功：account={} adapter={} subject={}",
                account.account_id,
                account.adapter_id,
                account.subject.as_deref().unwrap_or("-")
            )
        } else {
            format!(
                "OAuth sign-in complete: account={} adapter={} subject={}",
                account.account_id,
                account.adapter_id,
                account.subject.as_deref().unwrap_or("-")
            )
        }
    );
}

struct OAuthStdinReader {
    lines: tokio::sync::mpsc::Receiver<Result<String, std::io::Error>>,
    #[cfg(unix)]
    wake: Option<std::os::unix::net::UnixStream>,
    #[cfg(unix)]
    handle: Option<std::thread::JoinHandle<()>>,
}

impl OAuthStdinReader {
    fn spawn() -> Self {
        #[cfg(unix)]
        {
            // SAFETY: stdin fd 0 is open for process lifetime; dup gives an independent OwnedFd with FD_CLOEXEC.
            let raw = unsafe { std::os::fd::BorrowedFd::borrow_raw(0) };
            if let Ok(owned) = raw.try_clone_to_owned() {
                return Self::spawn_from_fd(owned);
            }
        }
        let (tx, lines) = tokio::sync::mpsc::channel::<Result<String, std::io::Error>>(8);
        let _ = std::thread::Builder::new()
            .name("morphz-oauth-stdin".to_string())
            .spawn(move || {
                use std::io::BufRead;
                let stdin = std::io::stdin();
                let mut locked = stdin.lock();
                loop {
                    let mut line = String::new();
                    match locked.read_line(&mut line) {
                        Ok(0) => break,
                        Ok(_) => {
                            while line.ends_with(['\n', '\r']) {
                                line.pop();
                            }
                            if tx.blocking_send(Ok(line)).is_err() {
                                break;
                            }
                        }
                        Err(error) if error.kind() == std::io::ErrorKind::Interrupted => {
                            continue;
                        }
                        Err(error) => {
                            let _ = tx.blocking_send(Err(error));
                            break;
                        }
                    }
                }
            });
        Self {
            lines,
            #[cfg(unix)]
            wake: None,
            #[cfg(unix)]
            handle: None,
        }
    }

    #[cfg(unix)]
    fn spawn_from_fd(fd: std::os::fd::OwnedFd) -> Self {
        let (tx, lines) = tokio::sync::mpsc::channel::<Result<String, std::io::Error>>(8);
        if let Ok((wake_rx, wake_tx)) = std::os::unix::net::UnixStream::pair() {
            let handle = std::thread::Builder::new()
                .name("morphz-oauth-stdin".to_string())
                .spawn(move || {
                    use std::os::fd::AsFd;
                    let mut chunk = [0_u8; 4096];
                    let mut pending = Vec::<u8>::new();
                    loop {
                        let mut fds = [
                            nix::poll::PollFd::new(fd.as_fd(), nix::poll::PollFlags::POLLIN),
                            nix::poll::PollFd::new(wake_rx.as_fd(), nix::poll::PollFlags::POLLIN),
                        ];
                        match nix::poll::poll(&mut fds, nix::poll::PollTimeout::NONE) {
                            Ok(_) => {}
                            Err(nix::errno::Errno::EINTR) => continue,
                            Err(error) => {
                                let _ = tx.blocking_send(Err(std::io::Error::from(error)));
                                break;
                            }
                        }
                        if fds[1].revents().is_some_and(|flags| !flags.is_empty()) {
                            break;
                        }
                        let Some(revents) = fds[0].revents() else {
                            continue;
                        };
                        if revents.intersects(
                            nix::poll::PollFlags::POLLIN | nix::poll::PollFlags::POLLHUP,
                        ) {
                            match nix::unistd::read(fd.as_fd(), &mut chunk) {
                                Ok(0) => {
                                    if !pending.is_empty() {
                                        while pending.last() == Some(&b'\r') {
                                            pending.pop();
                                        }
                                        let line = String::from_utf8_lossy(&pending).into_owned();
                                        let _ = tx.blocking_send(Ok(line));
                                    }
                                    break;
                                }
                                Ok(read) => {
                                    pending.extend_from_slice(&chunk[..read]);
                                    while let Some(pos) =
                                        pending.iter().position(|&byte| byte == b'\n')
                                    {
                                        let mut line_bytes =
                                            pending.drain(..=pos).collect::<Vec<u8>>();
                                        line_bytes.pop();
                                        if line_bytes.last() == Some(&b'\r') {
                                            line_bytes.pop();
                                        }
                                        let line =
                                            String::from_utf8_lossy(&line_bytes).into_owned();
                                        if tx.blocking_send(Ok(line)).is_err() {
                                            return;
                                        }
                                    }
                                }
                                Err(nix::errno::Errno::EINTR) => continue,
                                Err(error) => {
                                    let _ = tx.blocking_send(Err(std::io::Error::from(error)));
                                    break;
                                }
                            }
                        } else if revents.intersects(
                            nix::poll::PollFlags::POLLERR | nix::poll::PollFlags::POLLNVAL,
                        ) {
                            break;
                        }
                    }
                })
                .ok();
            return Self {
                lines,
                wake: Some(wake_tx),
                handle,
            };
        }
        Self {
            lines,
            wake: None,
            handle: None,
        }
    }

    async fn next_line(&mut self) -> Result<Option<String>, std::io::Error> {
        match self.lines.recv().await {
            Some(Ok(line)) => Ok(Some(line)),
            Some(Err(error)) => Err(error),
            None => Ok(None),
        }
    }
}

impl Drop for OAuthStdinReader {
    fn drop(&mut self) {
        self.lines.close();
        #[cfg(unix)]
        if let Some(wake) = self.wake.take() {
            let _ = wake.shutdown(std::net::Shutdown::Both);
        }
        #[cfg(unix)]
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
    }
}

async fn start_provider_account_login_for(
    runtime: &MorphzRuntime,
    account_id: &str,
    json: bool,
    locale: Locale,
    setup_shutdown: Option<PersistentShutdown>,
) -> Result<(), AppError> {
    let mut shutdown = setup_shutdown.unwrap_or_else(PersistentShutdown::install);
    let sdk = MorphzSdk::new(runtime.clone());
    let challenge = tokio::select! {
        biased;
        signal = shutdown.recv() => exit_aborted_by_shutdown_signal(signal),
        result = sdk.start_provider_oauth_login(account_id) => result?,
    };
    if json {
        println!("{}", serde_json::to_string_pretty(&challenge)?);
        return Ok(());
    }
    println!(
        "{}",
        if locale.is_chinese() {
            format!("OAuth 登录已创建：{}", challenge.login_id)
        } else {
            format!("OAuth login started: {}", challenge.login_id)
        }
    );
    match challenge.flow {
        OAuthFlowKind::AuthorizationCodePkce => {
            let url = challenge
                .authorization_url
                .as_deref()
                .ok_or("OAuth Adapter did not return an authorization URL")?;
            println!(
                "{}\n{url}",
                locale.text(
                    "Open this URL in your browser to authorize:",
                    "请在浏览器完成授权："
                )
            );
            if let Err(error) = open_dashboard_browser(url) {
                tracing::warn!(event_code = "app.oauth.browser_open_failed", %error, "Failed to open the OAuth authorization URL automatically");
            }
            if challenge.callback_mode == OAuthCallbackMode::Loopback {
                println!(
                    "{}",
                    locale.text(
                        "Waiting for the browser callback (or paste the redirected URL and press Enter, Ctrl+C to cancel)...",
                        "正在等待浏览器回调（也可直接粘贴回调完整 URL 并回车，按 Ctrl+C 取消）..."
                    )
                );
            } else {
                println!(
                    "{}",
                    locale.text(
                        "Paste the redirected callback URL (or code/state) and press Enter (Ctrl+C to cancel):",
                        "完成授权后请粘贴回调完整 URL 并回车（按 Ctrl+C 取消）："
                    )
                );
            }
            let mut stdin_lines = OAuthStdinReader::spawn();
            let mut stdin_open = true;
            let poll_secs = challenge.poll_interval_secs.max(1);
            let mut poll_tick = tokio::time::interval(std::time::Duration::from_secs(poll_secs));
            poll_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            poll_tick.tick().await;
            loop {
                tokio::select! {
                    biased;
                    signal = shutdown.recv() => {
                        let _ = sdk.cancel_provider_oauth_login(&challenge.login_id);
                        exit_aborted_by_shutdown_signal(signal);
                    }
                    _ = poll_tick.tick(), if challenge.callback_mode == OAuthCallbackMode::Loopback => {
                        let poll_outcome = tokio::select! {
                            biased;
                            signal = shutdown.recv() => {
                                let _ = sdk.cancel_provider_oauth_login(&challenge.login_id);
                                exit_aborted_by_shutdown_signal(signal);
                            }
                            result = sdk.continue_provider_oauth_login(&challenge.login_id, OAuthLoginCompletion::Poll) => result,
                        };
                        match poll_outcome {
                            Ok(OAuthLoginProgress::Complete { account }) => {
                                print_oauth_login_success(&account, locale);
                                return Ok(());
                            }
                            Ok(OAuthLoginProgress::Pending { .. }) => {}
                            Err(error) => return Err(error.into()),
                        }
                    }
                    line_res = stdin_lines.next_line(), if stdin_open => {
                        match line_res {
                            Ok(Some(line)) => {
                                let trimmed = line.trim();
                                if trimmed.is_empty() {
                                    continue;
                                }
                                let callback_outcome = tokio::select! {
                                    biased;
                                    signal = shutdown.recv() => {
                                        let _ = sdk.cancel_provider_oauth_login(&challenge.login_id);
                                        exit_aborted_by_shutdown_signal(signal);
                                    }
                                    result = sdk.continue_provider_oauth_login(
                                        &challenge.login_id,
                                        OAuthLoginCompletion::AuthorizationResponse {
                                            response: trimmed.to_string(),
                                        },
                                    ) => result,
                                };
                                match callback_outcome {
                                    Ok(OAuthLoginProgress::Complete { account }) => {
                                        print_oauth_login_success(&account, locale);
                                        return Ok(());
                                    }
                                    Ok(OAuthLoginProgress::Pending { .. }) => {}
                                    Err(error)
                                        if runtime
                                            .provider_oauth_login_exists(&challenge.login_id)
                                            .unwrap_or(false) =>
                                    {
                                        eprintln!(
                                            "{}",
                                            if locale.is_chinese() {
                                                format!("回调校验失败：{error}；请重新粘贴或等待浏览器回调。")
                                            } else {
                                                format!("Callback submission failed: {error}. Paste again or wait for the browser callback.")
                                            }
                                        );
                                    }
                                    Err(error) => return Err(error.into()),
                                }
                            }
                            Ok(None) | Err(_) => {
                                stdin_open = false;
                                if challenge.callback_mode != OAuthCallbackMode::Loopback {
                                    let _ = sdk.cancel_provider_oauth_login(&challenge.login_id);
                                    return Err(locale
                                        .text(
                                            "Standard input closed before an OAuth callback was submitted",
                                            "在提交 OAuth 回调前标准输入已关闭",
                                        )
                                        .into());
                                }
                            }
                        }
                    }
                }
            }
        }
        OAuthFlowKind::DeviceCode => {
            let url = challenge
                .verification_uri_complete
                .as_deref()
                .or(challenge.verification_uri.as_deref())
                .ok_or("OAuth Adapter did not return a device verification URL")?;
            println!(
                "{}\n{url}",
                locale.text("Open this URL in your browser:", "请打开：")
            );
            if let Some(code) = challenge.user_code.as_deref() {
                println!(
                    "{}",
                    if locale.is_chinese() {
                        format!("设备码：{code}")
                    } else {
                        format!("Device code: {code}")
                    }
                );
            }
            if let Err(error) = open_dashboard_browser(url) {
                tracing::warn!(event_code = "app.oauth.device_browser_open_failed", %error, "Failed to open the OAuth device-authorization URL automatically");
            }
            println!(
                "{}",
                locale.text(
                    "Waiting for device authorization (press Ctrl+C to cancel)...",
                    "正在等待设备授权完成（按 Ctrl+C 取消）..."
                )
            );
            let mut next_delay = challenge.poll_interval_secs.max(1);
            loop {
                tokio::select! {
                    biased;
                    signal = shutdown.recv() => {
                        let _ = sdk.cancel_provider_oauth_login(&challenge.login_id);
                        exit_aborted_by_shutdown_signal(signal);
                    }
                    _ = tokio::time::sleep(std::time::Duration::from_secs(next_delay)) => {
                        let poll_outcome = tokio::select! {
                            biased;
                            signal = shutdown.recv() => {
                                let _ = sdk.cancel_provider_oauth_login(&challenge.login_id);
                                exit_aborted_by_shutdown_signal(signal);
                            }
                            result = sdk.continue_provider_oauth_login(&challenge.login_id, OAuthLoginCompletion::Poll) => result,
                        };
                        match poll_outcome {
                            Ok(OAuthLoginProgress::Complete { account }) => {
                                print_oauth_login_success(&account, locale);
                                return Ok(());
                            }
                            Ok(OAuthLoginProgress::Pending { retry_after_secs }) => {
                                next_delay = retry_after_secs.max(1);
                            }
                            Err(error) => return Err(error.into()),
                        }
                    }
                }
            }
        }
    }
}

async fn complete_provider_account_login(
    runtime: &MorphzRuntime,
    invocation: &Invocation,
) -> Result<(), AppError> {
    let login_id = invocation.prompt_args().first().ok_or(
        "用法: morphz provider account complete LOGIN_ID [--poll | --code CODE --state STATE]",
    )?;
    let completion = if switch_enabled(invocation, "poll")? {
        OAuthLoginCompletion::Poll
    } else {
        OAuthLoginCompletion::AuthorizationCode {
            code: option_value(invocation, "code")
                .filter(|value| !value.trim().is_empty())
                .ok_or("授权码流程需要 --code")?
                .to_string(),
            state: option_value(invocation, "state")
                .filter(|value| !value.trim().is_empty())
                .ok_or("授权码流程需要 --state")?
                .to_string(),
        }
    };
    let progress = MorphzSdk::new(runtime.clone())
        .continue_provider_oauth_login(login_id, completion)
        .await?;
    if json_output(invocation) {
        println!("{}", serde_json::to_string_pretty(&progress)?);
        return Ok(());
    }
    match progress {
        OAuthLoginProgress::Pending { retry_after_secs } => println!(
            "授权尚未完成；约 {retry_after_secs} 秒后再次运行 `morphz provider account complete {login_id} --poll`。"
        ),
        OAuthLoginProgress::Complete { account } => println!(
            "OAuth 登录成功：account={} adapter={} subject={}",
            account.account_id,
            account.adapter_id,
            account.subject.as_deref().unwrap_or("-")
        ),
    }
    Ok(())
}

async fn logout_provider_account(
    runtime: &MorphzRuntime,
    invocation: &Invocation,
) -> Result<(), AppError> {
    let account_id = invocation
        .prompt_args()
        .first()
        .ok_or("用法: morphz provider account logout ACCOUNT")?;
    let deleted = MorphzSdk::new(runtime.clone())
        .logout_provider_oauth_account(account_id)
        .await?;
    if json_output(invocation) {
        println!(
            "{}",
            serde_json::to_string_pretty(&serde_json::json!({
                "account_id": account_id,
                "logged_out": deleted,
            }))?
        );
    } else if deleted {
        println!("已注销 OAuth 账号 '{account_id}'，Token 已从 Secret Store 删除。");
    } else {
        println!("账号 '{account_id}' 当前没有已保存的 OAuth Token。");
    }
    Ok(())
}

async fn mutate_provider_account(
    runtime: &MorphzRuntime,
    invocation: &Invocation,
    action: ProviderAccountControlAction,
) -> Result<(), AppError> {
    let account_id = invocation
        .prompt_args()
        .first()
        .ok_or("缺少 Auth Account ID")?;
    let expected_revision = option_value(invocation, "revision")
        .map(str::parse::<u64>)
        .transpose()
        .map_err(|_| "--revision 必须是非负整数")?;
    let state = MorphzSdk::new(runtime.clone())
        .control_provider_account(account_id, expected_revision, action)
        .await?;
    if json_output(invocation) {
        println!("{}", serde_json::to_string_pretty(&state)?);
    } else {
        println!(
            "账号 '{}' 已{}；status={:?} revision={}",
            account_id,
            match action {
                ProviderAccountControlAction::Enable => "启用",
                ProviderAccountControlAction::Disable => "禁用",
            },
            state.status,
            state.revision
        );
    }
    Ok(())
}

fn select_provider_account_test_route(
    snapshot: &morphz::provider::control::ProviderControlSnapshot,
    account_id: &str,
) -> Option<String> {
    snapshot
        .model_routes
        .iter()
        .find(|(_, route)| {
            route.candidates.iter().any(|candidate| {
                candidate.account.as_deref() == Some(account_id)
                    || (candidate.account.is_none()
                        && snapshot
                            .provider_instances
                            .get(&candidate.provider)
                            .is_some_and(|provider| {
                                provider.accounts.iter().any(|id| id == account_id)
                            }))
            })
        })
        .map(|(route_id, _)| route_id.clone())
}

async fn test_provider_account(
    runtime: &MorphzRuntime,
    invocation: &Invocation,
) -> Result<(), AppError> {
    let account_id = invocation
        .prompt_args()
        .first()
        .ok_or("缺少 Auth Account ID")?;
    let sdk = MorphzSdk::new(runtime.clone());
    let snapshot = sdk.provider_control_snapshot().await?;
    if !snapshot.auth_accounts.contains_key(account_id) {
        return Err(format!("Auth Account '{account_id}' 不存在").into());
    }
    let route_id = if let Some(route) = option_value(invocation, "route") {
        route.to_string()
    } else {
        select_provider_account_test_route(&snapshot, account_id)
            .ok_or_else(|| format!("Auth Account '{account_id}' 没有可用于诊断的 Model Route"))?
    };
    let diagnostic = sdk
        .diagnose_model_route(&route_id, Some(account_id))
        .await?;
    print_model_route_diagnostic(invocation, &diagnostic)?;
    Ok(())
}

async fn test_model_route(
    runtime: &MorphzRuntime,
    invocation: &Invocation,
) -> Result<(), AppError> {
    let route_id = invocation
        .prompt_args()
        .first()
        .ok_or("缺少 Model Route ID 或别名")?;
    let diagnostic = MorphzSdk::new(runtime.clone())
        .diagnose_model_route(route_id, option_value(invocation, "account"))
        .await?;
    print_model_route_diagnostic(invocation, &diagnostic)?;
    Ok(())
}

async fn refresh_model_catalog(
    runtime: &MorphzRuntime,
    invocation: &Invocation,
) -> Result<(), AppError> {
    let route_id = invocation
        .prompt_args()
        .first()
        .cloned()
        .unwrap_or_else(|| runtime.model());
    let diagnostic = MorphzSdk::new(runtime.clone())
        .refresh_model_catalog(&route_id, option_value(invocation, "account"))
        .await?;
    print_model_route_diagnostic(invocation, &diagnostic)?;
    Ok(())
}

fn print_model_route_diagnostic(
    invocation: &Invocation,
    diagnostic: &morphz::llm::ModelRouteDiagnostic,
) -> Result<(), AppError> {
    if json_output(invocation) {
        println!("{}", serde_json::to_string_pretty(diagnostic)?);
        return Ok(());
    }
    let binding = &diagnostic.binding;
    println!(
        "Route '{}' → {}/{} · account={} · protocol={}",
        binding.requested_alias,
        binding.provider_instance_id,
        binding.physical_model,
        binding.auth_account_id,
        binding.protocol
    );
    println!(
        "健康请求: {} · {} ms",
        if diagnostic.health_verified {
            "通过"
        } else {
            "失败"
        },
        diagnostic.elapsed_ms
    );
    if let Some(error) = diagnostic.health_error.as_deref() {
        println!("健康错误: {error}");
    }
    if let Some(error) = diagnostic.catalog_error.as_deref() {
        println!("目录错误: {error}");
    } else {
        println!(
            "远端模型目录: {} 个模型",
            diagnostic.discovered_models.len()
        );
        for model in &diagnostic.discovered_models {
            println!("  {model}");
        }
    }
    Ok(())
}

async fn list_models(
    app_config: &config::AppConfig,
    invocation: &Invocation,
) -> Result<(), AppError> {
    let provider_id = selected_provider_id(app_config, invocation)?;
    let models = list_provider_models(app_config, provider_id).await?;
    if json_output(invocation) {
        println!("{}", serde_json::to_string_pretty(&models)?);
    } else {
        for model in models {
            let selected = if app_config.llm.provider.as_deref() == Some(provider_id)
                && app_config.llm.model == model
            {
                "*"
            } else {
                " "
            };
            println!("{selected} {provider_id}/{model}");
        }
    }
    Ok(())
}

fn use_model(app_config: &config::AppConfig, invocation: &Invocation) -> Result<(), AppError> {
    let value = invocation
        .prompt_args()
        .first()
        .ok_or("用法: morphz model use [provider/]model")?;
    if let Some(route_id) = EffectiveProviderCatalog::from_config(app_config)
        .ok()
        .and_then(|catalog| {
            catalog
                .resolve_route(value)
                .ok()
                .map(|(route_id, _)| route_id.to_string())
        })
    {
        let path = config::managed_model_config_path()?;
        config::save_managed_inference_at(
            &path,
            None,
            &route_id,
            app_config.llm.reasoning_effort,
            None,
        )?;
        println!(
            "已将默认模型设为 {route_id}；配置将在下一次求值或重启后生效。\n{}",
            path.display()
        );
        return Ok(());
    }
    let (provider, model) = value
        .split_once('/')
        .filter(|(provider, _)| app_config.providers.contains_key(*provider))
        .map(|(provider, model)| (provider.to_string(), model.to_string()))
        .unwrap_or_else(|| {
            (
                app_config.llm.provider.clone().unwrap_or_default(),
                value.clone(),
            )
        });
    if provider.is_empty() {
        return Err("模型没有 Provider 前缀，且当前没有默认 Provider".into());
    }
    if !app_config.providers.contains_key(&provider) {
        return Err(format!("Provider '{provider}' 未定义").into());
    }
    let path = config::save_managed_model(&provider, &model)?;
    println!(
        "已将默认模型设为 {provider}/{model}；配置将在下一次求值或重启后生效。\n{}",
        path.display()
    );
    Ok(())
}

fn list_profiles(invocation: &Invocation) -> Result<(), AppError> {
    let profiles = config::list_profiles()?;
    let active = config::active_profile()?;
    if json_output(invocation) {
        println!(
            "{}",
            serde_json::to_string_pretty(&serde_json::json!({
                "active": active,
                "profiles": profiles,
            }))?
        );
    } else if profiles.is_empty() {
        println!("尚未创建 Profile；可在 Morphz 用户配置目录的 profiles/ 中添加 TOML 文件。");
    } else {
        for profile in profiles {
            let selected = if active.as_deref() == Some(&profile) {
                "*"
            } else {
                " "
            };
            println!("{selected} {profile}");
        }
    }
    Ok(())
}

fn show_profile(invocation: &Invocation) -> Result<(), AppError> {
    let profile = invocation
        .prompt_args()
        .first()
        .ok_or("用法: morphz profile show <NAME>")?;
    let cwd = std::env::current_dir()?;
    let resolved = config::resolve_config(
        &cwd,
        selected_config_path(invocation).as_deref(),
        Some(profile),
    )?;
    println!("{:#?}", resolved.config);
    Ok(())
}

fn use_profile(invocation: &Invocation) -> Result<(), AppError> {
    let profile = invocation
        .prompt_args()
        .first()
        .ok_or("用法: morphz profile use <NAME>")?;
    let path = config::select_active_profile(profile)?;
    println!("已将默认 Profile 设为 '{profile}'。\n{}", path.display());
    Ok(())
}

fn nonempty_prompt(prompt: String) -> Option<String> {
    (!prompt.trim().is_empty()).then_some(prompt)
}

fn generated_id(prefix: &str) -> String {
    format!(
        "{}_{}_{}",
        prefix,
        Utc::now().timestamp_nanos_opt().unwrap_or_default(),
        std::process::id()
    )
}

fn validate_identifier(kind: &str, value: &str) -> Result<(), AppError> {
    if value.is_empty()
        || value.len() > 128
        || !value
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.' | ':'))
    {
        return Err(
            format!("{kind} 必须为 1..=128 个 ASCII 字母、数字、点、横线、下划线或冒号").into(),
        );
    }
    Ok(())
}

async fn selected_context(
    runtime: &MorphzRuntime,
    invocation: &Invocation,
    default_context_id: &str,
) -> Result<morphz::memory::CognitiveContextRecord, AppError> {
    let context_id = if let Some(context) = option_value(invocation, "context") {
        context.to_string()
    } else if let Some(agent_id) = option_value(invocation, "agent") {
        runtime
            .get_agent(agent_id)
            .await?
            .ok_or_else(|| format!("Agent '{agent_id}' 不存在"))?
            .root_context_id
    } else {
        default_context_id.to_string()
    };
    let context = runtime
        .get_context(&context_id)
        .await?
        .ok_or_else(|| format!("Context '{context_id}' 不存在"))?;
    if let Some(agent_id) = option_value(invocation, "agent") {
        if context.agent_id != agent_id {
            return Err(format!(
                "Context '{}' 属于 Agent '{}'，与 --agent={} 不一致",
                context.id, context.agent_id, agent_id
            )
            .into());
        }
    }
    Ok(context)
}

async fn select_or_create_console_session(
    runtime: &MorphzRuntime,
    invocation: &Invocation,
    _default_agent_id: &str,
    default_context_id: &str,
) -> Result<SessionHandle, AppError> {
    let sdk = MorphzSdk::new(runtime.clone());
    let principal = sdk.default_principal();
    if let Some(session_id) = option_value(invocation, "session") {
        let record = sdk
            .get_session(&principal.principal_id, session_id)
            .await
            .map_err(|error| format!("无法恢复 Session '{session_id}': {error}"))?;
        ensure_active_session(&record)?;
        if option_value(invocation, "context")
            .is_some_and(|context_id| context_id != record.context_id)
        {
            return Err(format!(
                "Session '{}' 挂载在 Context '{}'，与 --context 不一致",
                record.id, record.context_id
            )
            .into());
        }
        if option_value(invocation, "agent").is_some_and(|agent_id| agent_id != record.agent_id) {
            return Err(format!(
                "Session '{}' 属于 Agent '{}'，与 --agent 不一致",
                record.id, record.agent_id
            )
            .into());
        }
        return Ok(runtime.session(session_id));
    }

    let context = selected_context(runtime, invocation, default_context_id).await?;
    if let Ok(session_id) = std::env::var("MORPHZ_SESSION_ID") {
        if !session_id.trim().is_empty() {
            validate_identifier("session_id", &session_id)?;
            match sdk.get_session(&principal.principal_id, &session_id).await {
                Ok(record) => {
                    ensure_active_session(&record)?;
                    return Ok(runtime.session(session_id));
                }
                Err(error) if error.code == SdkErrorCode::NotFound => {}
                Err(error) => return Err(error.into()),
            }
            let record = sdk
                .create_session(
                    principal,
                    NewSession {
                        id: session_id,
                        agent_id: context.agent_id,
                        context_id: context.id,
                        parent_session_id: None,
                        title: "环境指定终端 Session".to_string(),
                        mount_kind: SessionMountKind::ExistingContext,
                    },
                )
                .await?;
            return Ok(runtime.session(record.id));
        }
    }

    let session_id = generated_id("session");
    sdk.create_session(
        principal,
        NewSession {
            id: session_id.clone(),
            agent_id: context.agent_id,
            context_id: context.id,
            parent_session_id: None,
            title: "本地终端".to_string(),
            mount_kind: SessionMountKind::ExistingContext,
        },
    )
    .await?;
    Ok(runtime.session(session_id))
}

fn ensure_active_session(session: &SessionRecord) -> Result<(), AppError> {
    if session.status == SessionStatus::Archived {
        Err(format!("Session '{}' 已归档，不能恢复", session.id).into())
    } else {
        Ok(())
    }
}

async fn resolve_resumed_session(
    runtime: &MorphzRuntime,
    invocation: &Invocation,
) -> Result<(SessionHandle, String), AppError> {
    let sdk = MorphzSdk::new(runtime.clone());
    let principal = sdk.default_principal();
    let mut prompt_args = invocation.prompt_args().to_vec();
    let use_last = switch_enabled(invocation, "last")?;
    if use_last && option_value(invocation, "session").is_some() {
        return Err("resume 不能同时使用 --last 和 --session".into());
    }
    let session_id =
        if use_last || (option_value(invocation, "session").is_none() && prompt_args.is_empty()) {
            sdk.list_sessions_page(
                &principal.principal_id,
                morphz::memory::RuntimeDirectoryQuery {
                    context_id: option_value(invocation, "context").map(str::to_owned),
                    agent_id: option_value(invocation, "agent").map(str::to_owned),
                    limit: 1,
                    ..Default::default()
                },
            )
            .await?
            .sessions
            .into_iter()
            .next()
            .map(|session| session.id)
            .ok_or("没有可恢复的活跃 Session")?
        } else if let Some(session_id) = option_value(invocation, "session") {
            session_id.to_string()
        } else if !prompt_args.is_empty() {
            prompt_args.remove(0)
        } else {
            unreachable!("无位置参数时已按最近 Session 处理")
        };
    let record = sdk
        .get_session(&principal.principal_id, &session_id)
        .await
        .map_err(|error| format!("无法恢复 Session '{session_id}': {error}"))?;
    ensure_active_session(&record)?;
    Ok((runtime.session(session_id), prompt_args.join(" ")))
}

fn json_output(invocation: &Invocation) -> bool {
    option_value(invocation, "format") == Some("json")
}

async fn list_contexts(runtime: &MorphzRuntime, invocation: &Invocation) -> Result<(), AppError> {
    let page = runtime
        .read_runtime_directory_page(morphz::memory::RuntimeDirectoryQuery {
            kind: morphz::memory::RuntimeDirectoryKind::Contexts,
            include_archived: switch_enabled(invocation, "include-archived")?,
            agent_id: option_value(invocation, "agent").map(str::to_owned),
            cursor: option_value(invocation, "cursor").map(str::to_owned),
            limit: option_value(invocation, "limit")
                .map(str::parse)
                .transpose()?
                .unwrap_or(50),
            ..Default::default()
        })
        .await?;
    let records = &page.contexts;
    if json_output(invocation) {
        println!("{}", serde_json::to_string_pretty(&page)?);
    } else {
        for record in records {
            println!(
                "{}  [{}]  agent={}  {}",
                record.id,
                record.status.as_str(),
                record.agent_id,
                record.title
            );
        }
    }
    if !json_output(invocation) {
        if let Some(cursor) = page.next_cursor {
            println!("next_cursor={cursor}");
        }
    }
    Ok(())
}

async fn show_context(
    runtime: &MorphzRuntime,
    invocation: &Invocation,
    default_context_id: &str,
    status: bool,
) -> Result<(), AppError> {
    let id = invocation
        .prompt_args()
        .first()
        .map(String::as_str)
        .or_else(|| option_value(invocation, "context"))
        .unwrap_or(default_context_id);
    let record = runtime
        .get_context(id)
        .await?
        .ok_or_else(|| format!("Context '{id}' 不存在"))?;
    if status {
        let version = runtime.mind_version(id).await?;
        let overview = runtime
            .runtime_overview(morphz::runtime::RuntimeOverviewQuery {
                context_id: Some(id.to_owned()),
                include_archived: true,
                context_limit: Some(1),
                sessions_per_context: Some(1),
            })
            .await?;
        let context = overview
            .contexts
            .first()
            .ok_or("Context status disappeared")?;
        println!("{}  [{}]  mind_version={}  sessions={} active_sessions={} running_activations={}  agent={}  {}",
            record.id,record.status.as_str(),version,context.total_session_count,context.active_session_count,context.running_activation_count,record.agent_id,record.title);
    } else {
        println!("{}", serde_json::to_string_pretty(&record)?);
    }
    Ok(())
}

async fn audit_context(
    runtime: &MorphzRuntime,
    invocation: &Invocation,
    default_context_id: &str,
) -> Result<(), AppError> {
    let id = invocation
        .prompt_args()
        .first()
        .map(String::as_str)
        .or_else(|| option_value(invocation, "context"))
        .unwrap_or(default_context_id);
    let audit = MorphzSdk::new(runtime.clone())
        .audit_mind_projection(id)
        .await?;
    if json_output(invocation) {
        println!("{}", serde_json::to_string_pretty(&audit)?);
    } else {
        println!(
            "{}  matches={}  replayed_events=r{}:{}  projection={}:{}  full_events={}  snapshot={}  incremental_transactions={}  incremental_matches={}  latency_us=full:{}/incremental:{}/projection:{}",
            audit.context_id,
            audit.matches,
            audit.replayed_event_revision,
            audit.replayed_state_hash,
            audit
                .projection_revision
                .map(|revision| format!("r{revision}"))
                .unwrap_or_else(|| "missing".to_string()),
            audit.projection_hash.as_deref().unwrap_or("missing"),
            audit.events_scanned,
            audit
                .snapshot_revision
                .map(|revision| format!("r{revision}"))
                .unwrap_or_else(|| "missing".to_string()),
            audit
                .incremental_transactions_scanned
                .map(|count| count.to_string())
                .unwrap_or_else(|| "n/a".to_string()),
            audit
                .incremental_matches
                .map(|matches| matches.to_string())
                .unwrap_or_else(|| "n/a".to_string()),
            audit.full_replay_micros,
            audit
                .incremental_replay_micros
                .map(|micros| micros.to_string())
                .unwrap_or_else(|| "n/a".to_string()),
            audit.projection_validation_micros,
        );
    }
    if !audit.matches {
        return Err(format!("Context '{id}' 的 Mind Projection 与事件回放结果不一致").into());
    }
    Ok(())
}

fn selected_context_id<'a>(
    invocation: &'a Invocation,
    default_context_id: &'a str,
    positional: bool,
) -> &'a str {
    positional
        .then(|| invocation.prompt_args().first().map(String::as_str))
        .flatten()
        .or_else(|| option_value(invocation, "context"))
        .unwrap_or(default_context_id)
}

async fn inspect_recall_index(
    runtime: &MorphzRuntime,
    invocation: &Invocation,
    default_context_id: &str,
) -> Result<(), AppError> {
    let context_id = selected_context_id(invocation, default_context_id, true);
    let audit = runtime.inspect_recall_index(context_id).await?;
    println!("{}", serde_json::to_string_pretty(&audit)?);
    Ok(())
}

async fn rebuild_recall_index(
    runtime: &MorphzRuntime,
    invocation: &Invocation,
    default_context_id: &str,
) -> Result<(), AppError> {
    let context_id = selected_context_id(invocation, default_context_id, true);
    let audit = runtime.rebuild_recall_index(context_id).await?;
    println!("{}", serde_json::to_string_pretty(&audit)?);
    Ok(())
}

async fn search_context_recall(
    runtime: &MorphzRuntime,
    invocation: &Invocation,
    default_context_id: &str,
) -> Result<(), AppError> {
    let query = invocation.prompt_args().join(" ");
    let parse_time = |name: &str,
                      value: Option<&str>|
     -> Result<Option<chrono::DateTime<chrono::Utc>>, AppError> {
        value
            .map(|value| {
                chrono::DateTime::parse_from_rfc3339(value)
                    .map(|time| time.with_timezone(&chrono::Utc))
                    .map_err(|_| format!("--{name} 必须是 RFC 3339 时间").into())
            })
            .transpose()
    };
    let start_time = parse_time("since", option_value(invocation, "since"))?;
    let end_time = parse_time("until", option_value(invocation, "until"))?;
    if query.trim().is_empty() && start_time.is_none() && end_time.is_none() {
        return Err("context recall search 需要 QUERY 或 --since/--until 时间范围".into());
    }
    let limit = option_value(invocation, "limit")
        .unwrap_or("20")
        .parse::<usize>()
        .map_err(|_| "--limit 必须是整数")?
        .clamp(1, 100);
    let page = runtime
        .search_recall(RecallSearchRequest {
            context_id: selected_context_id(invocation, default_context_id, false).to_string(),
            query,
            start_time,
            end_time,
            limit,
            cursor: option_value(invocation, "cursor").map(ToOwned::to_owned),
            view_manifest: None,
        })
        .await?;
    println!("{}", serde_json::to_string_pretty(&page)?);
    Ok(())
}

async fn recall_context_frame(
    runtime: &MorphzRuntime,
    invocation: &Invocation,
    default_context_id: &str,
) -> Result<(), AppError> {
    let frame_id = invocation
        .prompt_args()
        .first()
        .ok_or("context recall frame 需要 FRAME")?
        .clone();
    let depth = option_value(invocation, "depth")
        .unwrap_or("0")
        .parse::<usize>()
        .map_err(|_| "--depth 必须是整数")?
        .min(4);
    let max_nodes = option_value(invocation, "max-nodes")
        .unwrap_or("32")
        .parse::<usize>()
        .map_err(|_| "--max-nodes 必须是整数")?
        .clamp(1, 128);
    let direction = match option_value(invocation, "direction").unwrap_or("ancestors") {
        "ancestors" => FrameRecallDirection::Ancestors,
        "descendants" => FrameRecallDirection::Descendants,
        "both" => FrameRecallDirection::Both,
        value => return Err(format!("未知 direction '{value}'").into()),
    };
    let page = runtime
        .recall_frame(FrameRecallRequest {
            context_id: selected_context_id(invocation, default_context_id, false).to_string(),
            frame_id,
            depth,
            direction,
            include_bodies: !switch_enabled(invocation, "no-bodies")?,
            include_events: switch_enabled(invocation, "include-events")?,
            frames_only: false,
            max_nodes,
            cursor: option_value(invocation, "cursor").map(ToOwned::to_owned),
            view_manifest: None,
        })
        .await?;
    println!("{}", serde_json::to_string_pretty(&page)?);
    Ok(())
}

async fn show_scheduler(
    runtime: &MorphzRuntime,
    invocation: &Invocation,
    default_context_id: &str,
) -> Result<(), AppError> {
    let context_id = option_value(invocation, "context").unwrap_or(default_context_id);
    let limit = option_value(invocation, "limit")
        .map(str::parse::<usize>)
        .transpose()
        .map_err(|_| "--limit 必须是正整数")?
        .unwrap_or(200);
    if limit == 0 || limit > 2_000 {
        return Err("--limit 必须在 1..=2000 之间".into());
    }
    let snapshot = MorphzSdk::new(runtime.clone())
        .scheduler_snapshot(
            context_id,
            SchedulerQuery {
                include_terminal: switch_enabled(invocation, "include-terminal")?,
                limit,
                ..Default::default()
            },
        )
        .await?;
    if json_output(invocation) {
        println!("{}", serde_json::to_string_pretty(&snapshot)?);
        return Ok(());
    }

    println!(
        "Scheduler context={} threads={} groups={} signals={} activations={}/{} jobs={} approvals={} schedules={} provider=queued:{}/in-flight:{}/max:{}/acquired:{} event_writer=queue:{}/events:{}/batches:{}/failed:{}/contention-retries:{}/largest:{} context=tx:{}/conflicts:{}/encodings:{}/events-scanned:{}",
        snapshot.context_id,
        snapshot.summary.open_threads,
        snapshot.thread_groups.len(),
        snapshot.summary.pending_signals,
        snapshot.summary.running_activations,
        snapshot.summary.queued_activations,
        snapshot.summary.active_jobs,
        snapshot.summary.pending_approvals,
        snapshot.summary.active_schedules,
        snapshot.model_provider.queued,
        snapshot.model_provider.in_flight,
        snapshot.model_provider.max_in_flight,
        snapshot.model_provider.acquired_total,
        snapshot.event_writer.queue_depth,
        snapshot.event_writer.committed_events,
        snapshot.event_writer.committed_batches,
        snapshot.event_writer.failed_batches,
        snapshot.event_writer.contention_retries,
        snapshot.event_writer.largest_batch,
        snapshot.context_capacity.context_transactions_total,
        snapshot.context_capacity.context_tx_conflicts_total,
        snapshot.context_capacity.context_encodings_total,
        snapshot.context_capacity.events_scanned_total,
    );
    for item in &snapshot.threads {
        println!(
            "{}  kind={} lifecycle={} phase={} lifetime={} supervisor={}:{} generation={} group={} outcome={} activations={} jobs={} signals={} schedules={}",
            item.thread.id,
            item.thread.kind.as_str(),
            item.thread.lifecycle.as_str(),
            item.phase.as_str(),
            item.thread.supervision.lifetime.as_str(),
            item.thread.supervision.supervisor_kind.as_str(),
            item.thread
                .supervision
                .supervisor_id
                .as_deref()
                .unwrap_or("-"),
            item.thread.supervision.generation,
            item.thread
                .supervision
                .thread_group_id
                .as_deref()
                .unwrap_or("-"),
            item.outcome
                .as_ref()
                .map(|outcome| outcome.terminal_kind.as_str())
                .unwrap_or("-"),
            item.activations.len(),
            item.activations
                .iter()
                .map(|value| value.jobs.len())
                .sum::<usize>(),
            item.pending_signals.len(),
            item.schedules.len(),
        );
    }
    for item in &snapshot.thread_groups {
        println!(
            "group {}  status={} policy={} supervisor={}:{} generation={} progress={}/{} successful={} barrier={}",
            item.group.id,
            item.group.status.as_str(),
            item.group.policy.as_str(),
            item.group.supervisor_kind.as_str(),
            item.group.supervisor_id,
            item.group.generation,
            item.group.terminal_count,
            item.group.required_count,
            item.group.successful_count,
            item.group.barrier_event_id.as_deref().unwrap_or("-"),
        );
        for member in &item.members {
            let outcome = item
                .outcomes
                .iter()
                .find(|outcome| outcome.thread_id == member.thread_id);
            println!(
                "  member {} required={} status={} outcome={} summary={}",
                member.thread_id,
                member.required,
                member.status.as_str(),
                member.outcome_id.as_deref().unwrap_or("-"),
                outcome
                    .and_then(|outcome| outcome.summary.as_deref())
                    .unwrap_or("-"),
            );
        }
    }
    Ok(())
}

async fn show_scheduler_thread(
    runtime: &MorphzRuntime,
    invocation: &Invocation,
    default_context_id: &str,
) -> Result<(), AppError> {
    let context_id = option_value(invocation, "context").unwrap_or(default_context_id);
    let thread_id = invocation
        .prompt_args()
        .first()
        .ok_or("用法: morphz scheduler thread show <THREAD_ID>")?;
    let detail = MorphzSdk::new(runtime.clone())
        .thread_detail(context_id, thread_id)
        .await?;
    println!("{}", serde_json::to_string_pretty(&detail)?);
    Ok(())
}

async fn control_scheduler_thread(
    runtime: &MorphzRuntime,
    invocation: &Invocation,
    default_context_id: &str,
    action: ThreadControlAction,
) -> Result<(), AppError> {
    let context_id = option_value(invocation, "context").unwrap_or(default_context_id);
    let thread_id = invocation
        .prompt_args()
        .first()
        .ok_or("用法: morphz scheduler thread <pause|resume|cancel> <THREAD_ID> [--reason=TEXT]")?;
    let sdk = MorphzSdk::new(runtime.clone());
    let detail = sdk.thread_detail(context_id, thread_id).await?;
    let expected_revision = option_value(invocation, "expected-revision")
        .map(str::parse::<u64>)
        .transpose()
        .map_err(|_| "--expected-revision 必须是非负整数")?
        .unwrap_or(detail.snapshot.thread.revision);
    let fallback_reason = match action {
        ThreadControlAction::Pause => "用户通过 CLI 暂停 Thread",
        ThreadControlAction::Resume => "用户通过 CLI 继续 Thread",
        ThreadControlAction::Cancel => "用户通过 CLI 取消 Thread",
    };
    let reason = option_value(invocation, "reason")
        .map(str::to_string)
        .or_else(|| {
            (invocation.prompt_args().len() > 1).then(|| invocation.prompt_args()[1..].join(" "))
        })
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| fallback_reason.to_string());
    match sdk
        .control_thread(context_id, thread_id, expected_revision, action, &reason)
        .await?
    {
        ThreadMutation::Updated(thread) => {
            println!("{}", serde_json::to_string_pretty(&thread)?);
            Ok(())
        }
        ThreadMutation::Conflict { current } => Err(format!(
            "Thread revision 冲突：期望 r{expected_revision}，当前 r{}",
            current.revision
        )
        .into()),
        ThreadMutation::NotFound => Err(format!("Thread '{thread_id}' 不存在").into()),
    }
}

async fn supersede_scheduler_thread(
    runtime: &MorphzRuntime,
    invocation: &Invocation,
    default_context_id: &str,
) -> Result<(), AppError> {
    let context_id = option_value(invocation, "context").unwrap_or(default_context_id);
    let args = invocation.prompt_args();
    let thread_id = args
        .first()
        .ok_or("用法: morphz scheduler thread supersede <THREAD_ID> <INTENT> [--reason=TEXT]")?;
    let intent = args.get(1..).unwrap_or_default().join(" ");
    if intent.trim().is_empty() {
        return Err("supersede 需要非空 INTENT".into());
    }
    let sdk = MorphzSdk::new(runtime.clone());
    let detail = sdk.thread_detail(context_id, thread_id).await?;
    let expected_revision = option_value(invocation, "expected-revision")
        .map(str::parse::<u64>)
        .transpose()
        .map_err(|_| "--expected-revision 必须是非负整数")?
        .unwrap_or(detail.snapshot.thread.revision);
    let reason = option_value(invocation, "reason")
        .filter(|value| !value.trim().is_empty())
        .unwrap_or("用户通过 CLI 修订 Thread");
    match sdk
        .supersede_thread(context_id, thread_id, expected_revision, &intent, reason)
        .await?
    {
        ThreadMutation::Updated(thread) => {
            println!("{}", serde_json::to_string_pretty(&thread)?);
            Ok(())
        }
        ThreadMutation::Conflict { current } => Err(format!(
            "Thread revision 冲突：期望 r{expected_revision}，当前 r{}",
            current.revision
        )
        .into()),
        ThreadMutation::NotFound => Err(format!("Thread '{thread_id}' 不存在").into()),
    }
}

async fn list_sessions(runtime: &MorphzRuntime, invocation: &Invocation) -> Result<(), AppError> {
    let sdk = MorphzSdk::new(runtime.clone());
    let principal = sdk.default_principal();
    let page = sdk
        .list_sessions_page(
            &principal.principal_id,
            morphz::memory::RuntimeDirectoryQuery {
                include_archived: switch_enabled(invocation, "include-archived")?,
                context_id: option_value(invocation, "context").map(str::to_owned),
                agent_id: option_value(invocation, "agent").map(str::to_owned),
                cursor: option_value(invocation, "cursor").map(str::to_owned),
                limit: option_value(invocation, "limit")
                    .map(str::parse)
                    .transpose()?
                    .unwrap_or(50),
                ..Default::default()
            },
        )
        .await?;
    let records = &page.sessions;
    if json_output(invocation) {
        println!("{}", serde_json::to_string_pretty(&page)?);
    } else {
        for record in records {
            println!(
                "{}  [{}; attention={}]  context={}  last={}  {}",
                record.id,
                record.status.as_str(),
                record.attention_state.as_str(),
                record.context_id,
                morphz::local_time::format_utc_for_local(record.last_activity_at),
                record.title
            );
        }
    }
    if !json_output(invocation) {
        if let Some(cursor) = page.next_cursor {
            println!("next_cursor={cursor}");
        }
    }
    Ok(())
}

async fn show_session(runtime: &MorphzRuntime, invocation: &Invocation) -> Result<(), AppError> {
    let id = invocation
        .prompt_args()
        .first()
        .map(String::as_str)
        .or_else(|| option_value(invocation, "session"))
        .ok_or("用法: morphz session show <ID>")?;
    let sdk = MorphzSdk::new(runtime.clone());
    let principal = sdk.default_principal();
    let record = sdk.get_session(&principal.principal_id, id).await?;
    println!("{}", serde_json::to_string_pretty(&record)?);
    Ok(())
}

async fn create_session_command(
    runtime: &MorphzRuntime,
    invocation: &Invocation,
    _default_agent_id: &str,
    default_context_id: &str,
) -> Result<(), AppError> {
    let sdk = MorphzSdk::new(runtime.clone());
    let principal = sdk.default_principal();
    let session_id = option_value(invocation, "id")
        .map(str::to_string)
        .unwrap_or_else(|| generated_id("session"));
    validate_identifier("session_id", &session_id)?;
    let source = selected_context(runtime, invocation, default_context_id).await?;
    let (context_id, mount_kind) = if switch_enabled(invocation, "independent")? {
        let context_id = generated_id("context");
        sdk.create_context(NewCognitiveContext {
            id: context_id.clone(),
            agent_id: source.agent_id.clone(),
            title: format!("{} 的独立认知副本", source.title),
        })
        .await?;
        if let Err(error) = runtime
            .seed_context_from_mind(&source.id, None, &context_id)
            .await
        {
            return Err(format!(
                "独立 Context '{}' 已创建，但从 '{}' 复制 Mind 失败: {error}",
                context_id, source.id
            )
            .into());
        }
        (context_id, SessionMountKind::NewContextFromMind)
    } else {
        (source.id, SessionMountKind::ExistingContext)
    };
    let record = sdk
        .create_session(
            principal,
            NewSession {
                id: session_id,
                agent_id: source.agent_id,
                context_id,
                parent_session_id: None,
                title: option_value(invocation, "title")
                    .unwrap_or("新 Session")
                    .chars()
                    .take(200)
                    .collect(),
                mount_kind,
            },
        )
        .await?;
    println!("{}", serde_json::to_string_pretty(&record)?);
    Ok(())
}

async fn list_agents(runtime: &MorphzRuntime, invocation: &Invocation) -> Result<(), AppError> {
    let page = runtime
        .read_runtime_directory_page(morphz::memory::RuntimeDirectoryQuery {
            kind: morphz::memory::RuntimeDirectoryKind::Agents,
            include_archived: switch_enabled(invocation, "include-archived")?,
            cursor: option_value(invocation, "cursor").map(str::to_owned),
            limit: option_value(invocation, "limit")
                .map(str::parse)
                .transpose()?
                .unwrap_or(50),
            ..Default::default()
        })
        .await?;
    if json_output(invocation) {
        println!("{}", serde_json::to_string_pretty(&page)?);
    } else {
        for record in page.agents {
            println!(
                "{}  [{}]  root_context={}  {}",
                record.id,
                record.status.as_str(),
                record.root_context_id,
                record.title
            );
        }
        if let Some(cursor) = page.next_cursor {
            println!("next_cursor={cursor}");
        }
    }
    Ok(())
}

async fn show_agent(
    runtime: &MorphzRuntime,
    invocation: &Invocation,
    default_agent_id: &str,
) -> Result<(), AppError> {
    let id = invocation
        .prompt_args()
        .first()
        .map(String::as_str)
        .or_else(|| option_value(invocation, "agent"))
        .unwrap_or(default_agent_id);
    let record = runtime
        .get_agent(id)
        .await?
        .ok_or_else(|| format!("Agent '{id}' 不存在"))?;
    println!("{}", serde_json::to_string_pretty(&record)?);
    Ok(())
}

async fn create_agent_command(
    runtime: &MorphzRuntime,
    invocation: &Invocation,
) -> Result<(), AppError> {
    let agent_id = option_value(invocation, "id")
        .map(str::to_string)
        .unwrap_or_else(|| generated_id("agent"));
    validate_identifier("agent_id", &agent_id)?;
    let context_id = generated_id("context");
    let session_id = generated_id("session");
    let title = option_value(invocation, "title").unwrap_or("新 Agent");
    let bundle = runtime
        .create_agent_bundle(
            NewAgent {
                id: agent_id.clone(),
                title: title.chars().take(200).collect(),
                root_context_id: context_id.clone(),
            },
            NewCognitiveContext {
                id: context_id.clone(),
                agent_id: agent_id.clone(),
                title: format!("{title} 的根 Context"),
            },
            NewSession {
                id: session_id,
                agent_id,
                context_id,
                parent_session_id: None,
                title: "初始 Session".to_string(),
                mount_kind: SessionMountKind::NewBlankContext,
            },
        )
        .await?;
    println!("{}", serde_json::to_string_pretty(&bundle)?);
    Ok(())
}

async fn list_objectives(
    runtime: &MorphzRuntime,
    invocation: &Invocation,
    default_context_id: &str,
) -> Result<(), AppError> {
    let context_id = option_value(invocation, "context").unwrap_or(default_context_id);
    let page = runtime
        .activity_collection_page(&morphz::memory::activity_page::ActivityPageQuery {
            context_id: context_id.to_owned(),
            collection: morphz::memory::activity_page::ActivityCollection::Objectives,
            include_terminal: switch_enabled(invocation, "include-terminal")?,
            cursor: option_value(invocation, "cursor").map(str::to_owned),
            limit: option_value(invocation, "limit")
                .map(str::parse)
                .transpose()?
                .unwrap_or(50),
            metadata_only: true,
        })
        .await?;
    if json_output(invocation) {
        println!(
            "{}",
            serde_json::to_string_pretty(
                &serde_json::json!({"objectives":page.objectives,"bodies_loaded":false,"has_more":page.has_more,"next_cursor":page.next_cursor})
            )?
        );
    } else {
        for record in page.objectives {
            println!(
                "{}  [{}]  rev={}  session={}  {}",
                record.id,
                record.status.as_str(),
                record.revision,
                record.coordinator_session_id,
                record
                    .stated_objective
                    .replace('\n', " ")
                    .chars()
                    .take(120)
                    .collect::<String>()
            );
        }
        if let Some(cursor) = page.next_cursor {
            println!("next_cursor={cursor}");
        }
    }
    Ok(())
}

async fn show_objective(runtime: &MorphzRuntime, invocation: &Invocation) -> Result<(), AppError> {
    let id = invocation
        .prompt_args()
        .first()
        .ok_or("用法: morphz objective show <ID>")?;
    let record = runtime
        .get_objective(id)
        .await?
        .ok_or_else(|| format!("Objective '{id}' 不存在"))?;
    println!("{}", serde_json::to_string_pretty(&record)?);
    Ok(())
}

fn list_harnesses(runtime: &MorphzRuntime, invocation: &Invocation) -> Result<(), AppError> {
    let sdk = MorphzSdk::new(runtime.clone());
    let harnesses = sdk.list_harnesses();
    if json_output(invocation) {
        println!("{}", serde_json::to_string_pretty(&harnesses)?);
    } else if harnesses.is_empty() {
        println!("尚未安装 Harness");
    } else {
        for harness in harnesses {
            let capabilities = if harness.capabilities.is_empty() {
                "-".to_string()
            } else {
                harness.capabilities.join(",")
            };
            println!(
                "{}@{}\t{}\t{}",
                harness.id, harness.version, harness.title, capabilities
            );
        }
    }
    Ok(())
}

fn show_harness(runtime: &MorphzRuntime, invocation: &Invocation) -> Result<(), AppError> {
    let sdk = MorphzSdk::new(runtime.clone());
    let exact_value = invocation
        .prompt_args()
        .first()
        .ok_or("用法: morphz harness show <ID@VERSION>")?;
    let exact = parse_exact_harness_ref(exact_value)?;
    let harness = sdk.get_harness(&exact.id, &exact.version)?;
    if json_output(invocation) {
        println!("{}", serde_json::to_string_pretty(&harness)?);
    } else {
        println!(
            "{}@{}\n{}\ncapabilities={}",
            harness.id,
            harness.version,
            harness.title,
            if harness.capabilities.is_empty() {
                "-".to_string()
            } else {
                harness.capabilities.join(",")
            }
        );
    }
    Ok(())
}

fn harness_authoring_command(invocation: &Invocation) -> Result<(), AppError> {
    let path = Path::new(
        invocation
            .prompt_args()
            .first()
            .ok_or("Harness source path is required")?,
    );
    if invocation.command_path() == ["harness", "format"] {
        let write = invocation.has_option("write");
        let check = invocation.has_option("check");
        let (source, changed) = morphz::harness_authoring::format(path, write, check)?;
        if check && changed {
            return Err(format!("{} needs formatting", path.display()).into());
        }
        if !write && !check {
            print!("{source}");
        }
        return Ok(());
    }
    let report = match morphz::harness_authoring::check(
        path,
        option_value(invocation, "tool-schema").map(Path::new),
    ) {
        Ok(report) => report,
        Err(error) => serde_json::json!({"valid":false,"source":path,"message":error.to_string()}),
    };
    if json_output(invocation) {
        println!("{}", serde_json::to_string_pretty(&report)?);
    } else if report["valid"] == true {
        println!(
            "Harness {}@{}: offline syntax, types and static effects checked.",
            report["id"].as_str().unwrap_or_default(),
            report["version"].as_str().unwrap_or_default()
        );
        if report["tool_contracts_verified"] != true {
            println!("Tool contract validation is incomplete. Missing schemas: {}. Coverage: {}. Dynamic arguments and live authority must be checked at execution.", report["unresolved_tool_schemas"], report["tool_schema_coverage"]);
        }
    } else {
        eprintln!(
            "{}",
            report["message"].as_str().unwrap_or("Harness check failed")
        );
    }
    if report["valid"] != true {
        return Err("Harness check failed; no package was installed or executed".into());
    }
    Ok(())
}

async fn install_harness_remote(invocation: &Invocation) -> Result<(), AppError> {
    if let Some(cwd) = option_value(invocation, "cwd") {
        std::env::set_current_dir(cwd)?;
    }
    let path = invocation
        .prompt_args()
        .first()
        .ok_or("A .hns package path is required")?;
    let package = HarnessPackage::load(path)?;
    let base = reqwest::Url::parse(option_value(invocation, "server-url").unwrap())?;
    if !base.username().is_empty()
        || base.password().is_some()
        || base.query().is_some()
        || base.fragment().is_some()
        || !(base.scheme() == "https"
            || (base.scheme() == "http"
                && matches!(base.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"))))
    {
        return Err("Harness installation requires HTTPS or a loopback HTTP Runtime URL without embedded credentials".into());
    }
    let mut client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(std::time::Duration::from_secs(30));
    if morphz::http_transport::is_local_or_loopback_endpoint(base.as_str()) {
        client = client.no_proxy();
    }
    let client = client.build()?;
    let mut request = client.post(base.join("/api/admin/harnesses")?)
        .json(&serde_json::json!({"source":package.loadable_source(),"artifact_hash":package.artifact_hash}));
    let token_name = option_value(invocation, "token-env").unwrap_or("MORPHZ_DASHBOARD_TOKEN");
    if !token_name
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '_')
        || token_name.is_empty()
    {
        return Err("Invalid operator credential environment variable name".into());
    }
    if let Ok(token) = std::env::var(token_name) {
        if !token.trim().is_empty() {
            request = request.bearer_auth(token);
        }
    }
    let mut response = request.send().await?;
    let status = response.status();
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await? {
        if bytes.len() + chunk.len() > 65536 {
            return Err("Runtime installation receipt exceeds the limit".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    if !status.is_success() {
        return Err(format!(
            "Live Harness installation failed ({status}): {}",
            String::from_utf8_lossy(&bytes)
        )
        .into());
    }
    let receipt: serde_json::Value = serde_json::from_slice(&bytes)?;
    if receipt["artifact_hash"].as_str() != Some(&package.artifact_hash)
        || receipt["harness"]["id"].as_str() != Some(&package.manifest.id)
        || receipt["harness"]["version"].as_str() != Some(&package.manifest.version)
    {
        return Err("Runtime installation receipt does not match the exact package".into());
    }
    if json_output(invocation) {
        println!("{}", serde_json::to_string_pretty(&receipt)?);
    } else {
        println!(
            "Installed {}@{} into the running Runtime",
            package.manifest.id, package.manifest.version
        );
    }
    Ok(())
}

async fn install_harness(runtime: &MorphzRuntime, invocation: &Invocation) -> Result<(), AppError> {
    let sdk = MorphzSdk::new(runtime.clone());
    let path = invocation
        .prompt_args()
        .first()
        .ok_or("用法: morphz harness install <PACKAGE.hns>")?;
    let package = HarnessPackage::load(path)?;
    let artifact_hash = package.artifact_hash.clone();
    let descriptor = sdk.install_harness_package(package).await?;
    if json_output(invocation) {
        println!(
            "{}",
            serde_json::to_string_pretty(&serde_json::json!({
                "id": descriptor.id,
                "version": descriptor.version,
                "title": descriptor.title,
                "capabilities": descriptor.capabilities,
                "artifact_hash": artifact_hash,
            }))?
        );
    } else {
        println!(
            "已安装 Harness {}@{}\nartifact={}",
            descriptor.id, descriptor.version, artifact_hash
        );
    }
    Ok(())
}

async fn objective_session(
    runtime: &MorphzRuntime,
    invocation: &Invocation,
    context_id: &str,
) -> Result<SessionRecord, AppError> {
    if let Some(session_id) = option_value(invocation, "session") {
        let session = runtime
            .get_session(session_id)
            .await?
            .ok_or_else(|| format!("Session '{session_id}' 不存在"))?;
        ensure_active_session(&session)?;
        if session.context_id != context_id {
            return Err(format!(
                "Session '{}' 挂载在 Context '{}'，不是 Objective Context '{}'",
                session.id, session.context_id, context_id
            )
            .into());
        }
        return Ok(session);
    }
    if let Some(session) = runtime
        .list_context_sessions(context_id, false)
        .await?
        .into_iter()
        .next()
    {
        return Ok(session);
    }
    let context = runtime
        .get_context(context_id)
        .await?
        .ok_or_else(|| format!("Context '{context_id}' 不存在"))?;
    runtime
        .create_session(NewSession {
            id: generated_id("session"),
            agent_id: context.agent_id,
            context_id: context.id,
            parent_session_id: None,
            title: "Objective Coordinator".to_string(),
            mount_kind: SessionMountKind::ExistingContext,
        })
        .await
}

async fn create_objective_command(
    runtime: &MorphzRuntime,
    invocation: &Invocation,
    default_context_id: &str,
) -> Result<(), AppError> {
    let stated_objective = invocation.prompt();
    if stated_objective.trim().is_empty() {
        return Err(
            "用法: morphz objective create [--session=ID] [--harness=ID@VERSION] GOAL...".into(),
        );
    }
    let context_id = option_value(invocation, "context").unwrap_or(default_context_id);
    let context = runtime
        .get_context(context_id)
        .await?
        .ok_or_else(|| format!("Context '{context_id}' 不存在"))?;
    let session = objective_session(runtime, invocation, context_id).await?;
    if session.agent_id != context.agent_id {
        return Err("Objective coordinator Session 与 Context 的 Agent 不一致".into());
    }
    let objective_id = option_value(invocation, "id")
        .map(str::to_string)
        .unwrap_or_else(|| generated_id("objective"));
    validate_identifier("objective_id", &objective_id)?;
    let token_budget = option_value(invocation, "token-budget")
        .map(|value| {
            value
                .parse::<u64>()
                .map_err(|_| "--token-budget 必须是正整数")
                .and_then(|value| {
                    (value > 0)
                        .then_some(value)
                        .ok_or("--token-budget 必须大于 0")
                })
        })
        .transpose()?;
    let harness = option_value(invocation, "harness")
        .map(parse_exact_harness_ref)
        .transpose()?;
    let mut events = runtime.subscribe("*", 256);
    let source_event_id = generated_id("objective_request");
    let sdk = MorphzSdk::new(runtime.clone());
    let result = sdk
        .create_objective(
            &sdk.default_principal(),
            CreateObjectiveCommand {
                model_selection: morphz::model_selection::ModelSelection {
                    model: option_value(invocation, "model").map(str::to_string),
                    reasoning_effort: option_value(invocation, "reasoning-effort")
                        .map(str::to_string),
                },
                id: objective_id,
                coordinator_session_id: session.id.clone(),
                delivery_session_id: None,
                parent_objective_id: None,
                stated_objective,
                token_budget,
                source_event_id,
                source_origin: ObjectiveRequestOrigin::Cli,
                harness,
            },
        )
        .await?;
    let objective = result.objective;
    eprintln!(
        "[Objective 已启动] {}  session={}  revision={}{}",
        objective.id,
        objective.coordinator_session_id,
        objective.revision,
        result
            .harness_binding
            .as_ref()
            .map(|binding| format!(
                "  harness={}@{}",
                binding.harness_id, binding.harness_version
            ))
            .unwrap_or_default()
    );
    monitor_objective(runtime, &objective.id, &session.id, &mut events).await
}

fn parse_exact_harness_ref(value: &str) -> Result<ExactHarnessRef, AppError> {
    let (id, version) = value
        .rsplit_once('@')
        .filter(|(id, version)| !id.trim().is_empty() && !version.trim().is_empty())
        .ok_or("--harness 必须使用精确的 ID@VERSION 格式")?;
    validate_identifier("harness_id", id)?;
    if version.len() > 128
        || !version
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.' | ':' | '+'))
    {
        return Err(
            "harness_version 必须为 1..=128 个 ASCII 字母、数字、点、加号、横线、下划线或冒号"
                .into(),
        );
    }
    Ok(ExactHarnessRef {
        id: id.to_string(),
        version: version.to_string(),
    })
}

async fn edit_objective_command(
    runtime: &MorphzRuntime,
    invocation: &Invocation,
) -> Result<(), AppError> {
    let id = invocation
        .prompt_args()
        .first()
        .ok_or("用法: morphz objective edit <ID> NEW_GOAL...")?;
    let stated_objective = invocation.prompt_args()[1..].join(" ");
    if stated_objective.trim().is_empty() {
        return Err("objective edit 缺少 NEW_GOAL".into());
    }
    let current = runtime
        .get_objective(id)
        .await?
        .ok_or_else(|| format!("Objective '{id}' 不存在"))?;
    print_objective_mutation(
        runtime
            .edit_objective(id, current.revision, &stated_objective)
            .await?,
    )
}

fn lifecycle_reason(invocation: &Invocation, fallback: &str) -> String {
    option_value(invocation, "reason")
        .map(str::to_string)
        .or_else(|| {
            (invocation.prompt_args().len() > 1).then(|| invocation.prompt_args()[1..].join(" "))
        })
        .filter(|reason| !reason.trim().is_empty())
        .unwrap_or_else(|| fallback.to_string())
}

async fn pause_objective_command(
    runtime: &MorphzRuntime,
    invocation: &Invocation,
) -> Result<(), AppError> {
    let id = invocation
        .prompt_args()
        .first()
        .ok_or("用法: morphz objective pause <ID> [--reason=TEXT]")?;
    let current = runtime
        .get_objective(id)
        .await?
        .ok_or_else(|| format!("Objective '{id}' 不存在"))?;
    print_objective_mutation(
        runtime
            .pause_objective(
                id,
                current.revision,
                &lifecycle_reason(invocation, "用户通过 CLI 暂停"),
            )
            .await?,
    )
}

async fn resume_objective_command(
    runtime: &MorphzRuntime,
    invocation: &Invocation,
) -> Result<(), AppError> {
    let id = invocation
        .prompt_args()
        .first()
        .ok_or("用法: morphz objective resume <ID> [--reason=TEXT]")?;
    let current = runtime
        .get_objective(id)
        .await?
        .ok_or_else(|| format!("Objective '{id}' 不存在"))?;
    let mut events = runtime.subscribe("*", 256);
    let mutation = runtime
        .resume_objective(
            id,
            current.revision,
            &lifecycle_reason(invocation, "用户通过 CLI 恢复"),
        )
        .await?;
    let updated = mutation_updated(mutation)?;
    eprintln!(
        "[Objective 已恢复] {}  revision={}",
        updated.id, updated.revision
    );
    monitor_objective(
        runtime,
        &updated.id,
        &updated.delivery_session_id,
        &mut events,
    )
    .await
}

async fn cancel_objective_command(
    runtime: &MorphzRuntime,
    invocation: &Invocation,
) -> Result<(), AppError> {
    let id = invocation
        .prompt_args()
        .first()
        .ok_or("用法: morphz objective cancel <ID> [--reason=TEXT]")?;
    let current = runtime
        .get_objective(id)
        .await?
        .ok_or_else(|| format!("Objective '{id}' 不存在"))?;
    print_objective_mutation(
        runtime
            .cancel_objective(
                id,
                current.revision,
                &lifecycle_reason(invocation, "用户通过 CLI 取消"),
            )
            .await?,
    )
}

fn mutation_updated(
    mutation: ObjectiveMutation,
) -> Result<morphz::memory::ObjectiveRecord, AppError> {
    match mutation {
        ObjectiveMutation::Updated(updated) => Ok(updated),
        ObjectiveMutation::Conflict { current } => Err(format!(
            "Objective revision 冲突；当前 revision={} status={}",
            current.revision,
            current.status.as_str()
        )
        .into()),
        ObjectiveMutation::NotFound => Err("Objective 不存在".into()),
    }
}

fn print_objective_mutation(mutation: ObjectiveMutation) -> Result<(), AppError> {
    let updated = mutation_updated(mutation)?;
    println!("{}", serde_json::to_string_pretty(&updated)?);
    Ok(())
}

#[derive(Debug, Default)]
struct ObjectiveMonitorDeliveryState {
    terminal_delivery_at: Option<std::time::Instant>,
    terminal_observed_at: Option<std::time::Instant>,
}

impl ObjectiveMonitorDeliveryState {
    const COMMIT_RACE_WINDOW: std::time::Duration = std::time::Duration::from_millis(250);

    fn record_terminal_delivery(&mut self, now: std::time::Instant) {
        self.terminal_delivery_at = Some(now);
    }

    fn clear_pending_delivery(&mut self) {
        self.terminal_delivery_at = None;
    }

    fn evaluate(
        &mut self,
        stopped: bool,
        now: std::time::Instant,
        grace: std::time::Duration,
    ) -> bool {
        if stopped {
            let observed_at = *self.terminal_observed_at.get_or_insert(now);
            self.terminal_delivery_at.is_some()
                || now.saturating_duration_since(observed_at) >= grace
        } else {
            if self.terminal_delivery_at.is_some_and(|delivered_at| {
                now.saturating_duration_since(delivered_at) >= Self::COMMIT_RACE_WINDOW
            }) {
                self.terminal_delivery_at = None;
            }
            self.terminal_observed_at = None;
            false
        }
    }
}

async fn monitor_objective(
    runtime: &MorphzRuntime,
    objective_id: &str,
    delivery_session_id: &str,
    events: &mut RuntimeEventStream,
) -> Result<(), AppError> {
    const TERMINAL_DELIVERY_GRACE: std::time::Duration = std::time::Duration::from_secs(2);
    let mut durable_changes = runtime.subscribe_event_changes()?;
    let mut durable_changes_open = true;
    let mut delivery_state = ObjectiveMonitorDeliveryState::default();
    let mut needs_refresh = true;
    let mut objective: Option<morphz::memory::ObjectiveRecord> = None;

    loop {
        if needs_refresh || objective.is_none() {
            objective = Some(
                runtime
                    .get_objective(objective_id)
                    .await?
                    .ok_or_else(|| format!("Objective '{objective_id}' 在运行中丢失"))?,
            );
            needs_refresh = false;
        }
        let current = objective.as_ref().expect("objective refreshed above");
        let stopped = current.status.is_terminal()
            || matches!(
                current.status,
                ObjectiveStatus::Paused | ObjectiveStatus::Blocked
            );
        // Prefer the semantic delivery boundary. If a terminal
        // objective_update cancelled every successor Activation before a
        // Final/NoReply could be emitted, the durable Objective remains
        // authoritative and ends the CLI after a short delivery grace.
        // While `!stopped`, always clear prior terminal deliveries so an
        // intermediate multi-turn reply cannot skip the final turn's delivery.
        if delivery_state.evaluate(stopped, std::time::Instant::now(), TERMINAL_DELIVERY_GRACE) {
            eprintln!(
                "[Objective 结束监控] {}  status={}  revision={}",
                current.id,
                current.status.as_str(),
                current.revision
            );
            return Ok(());
        }
        if !stopped && !durable_changes_open {
            return Err("Objective 持久化变更通知通道已关闭".into());
        }

        let terminal_observed_at = delivery_state.terminal_observed_at;
        let grace_wait = async {
            match terminal_observed_at {
                Some(observed_at) => {
                    tokio::time::sleep(
                        TERMINAL_DELIVERY_GRACE.saturating_sub(observed_at.elapsed()),
                    )
                    .await;
                }
                None => std::future::pending::<()>().await,
            }
        };
        tokio::pin!(grace_wait);
        tokio::select! {
            event = events.recv() => {
                let event = event.ok_or("Objective 事件通道已关闭")?;
                if event.topic.starts_with("objective/")
                    && event.payload.get("objective_id").and_then(serde_json::Value::as_str)
                        == Some(objective_id)
                {
                    needs_refresh = true;
                }
                let Some((event_session, text, kind)) = console_message_from_event(&event) else {
                    continue;
                };
                if event_session != delivery_session_id {
                    continue;
                }
                match kind {
                    ConsoleMessageKind::Final => {
                        if !text.trim().is_empty() {
                            println!("{text}");
                        }
                    }
                    ConsoleMessageKind::NoReply => {}
                    ConsoleMessageKind::Message => {
                        if !text.trim().is_empty() {
                            println!("{text}");
                        }
                    }
                    ConsoleMessageKind::Coordination => print_session_coordination(&text),
                    ConsoleMessageKind::Progress => {
                        if !text.trim().is_empty() {
                            eprintln!("[Agent 进度] {text}");
                        }
                    }
                    ConsoleMessageKind::ToolCall => eprintln!("{text}"),
                    ConsoleMessageKind::Approval => {
                        let mut stdin = std::io::stdin().lock();
                        let mut stderr = std::io::stderr();
                        prompt_for_human_approval(&text, runtime, &mut stdin, &mut stderr)
                            .await
                            .map_err(|error| format!("审批失败: {error}"))?;
                    }
                }
                if matches!(kind, ConsoleMessageKind::Final | ConsoleMessageKind::NoReply) {
                    delivery_state.record_terminal_delivery(std::time::Instant::now());
                    needs_refresh = true;
                } else {
                    delivery_state.clear_pending_delivery();
                }
            }
            changed = durable_changes.changed(), if durable_changes_open => {
                match changed {
                    Ok(()) => needs_refresh = true,
                    Err(_) => {
                        if !stopped {
                            return Err("Objective 持久化变更通知通道已关闭".into());
                        }
                        durable_changes_open = false;
                    }
                }
            }
            _ = &mut grace_wait => {
                needs_refresh = true;
            }
        }
    }
}

async fn list_jobs(runtime: &MorphzRuntime, invocation: &Invocation) -> Result<(), AppError> {
    let page = runtime
        .delegation_page(&morphz::memory::delegation_page::DelegationPageQuery {
            include_terminal: true,
            cursor: option_value(invocation, "cursor").map(str::to_string),
            limit: option_value(invocation, "limit")
                .map(str::parse::<usize>)
                .transpose()?
                .unwrap_or(100)
                .clamp(1, 200),
            ..Default::default()
        })
        .await?;
    if json_output(invocation) {
        println!(
            "{}",
            serde_json::to_string_pretty(&serde_json::json!({
                "delegations": page.delegations,
                "has_more": page.has_more,
                "next_cursor": page.next_cursor,
            }))?
        );
    } else {
        for job in &page.delegations {
            println!(
                "{}  [{}]  {} -> {}  {}",
                job.id,
                job.status.as_str(),
                job.parent_session_id,
                job.child_session_id,
                job.task
                    .replace('\n', " ")
                    .chars()
                    .take(100)
                    .collect::<String>()
            );
        }
        if page.has_more {
            if let Some(cursor) = page.next_cursor.as_deref() {
                println!(
                    "... 当前页最多显示 {} 条；下一页请运行：morphz job list --cursor {cursor}",
                    page.delegations.len()
                );
            }
        }
    }
    Ok(())
}

async fn cancel_job(runtime: &MorphzRuntime, invocation: &Invocation) -> Result<(), AppError> {
    let id = invocation
        .prompt_args()
        .first()
        .ok_or("用法: morphz job cancel <ID>")?;
    let cancelled = runtime.cancel_delegation_tree(id).await?;
    println!("已取消 {} 个任务（包含递归子任务）。", cancelled.len());
    Ok(())
}

#[cfg_attr(not(test), allow(dead_code))]
fn doctor_provider_summary_with_account(
    app_config: &config::AppConfig,
) -> (&'static str, String, Option<(String, String)>) {
    let has_model_config = app_config.llm.provider.is_some()
        || !app_config.model_routes.is_empty()
        || !app_config.provider_instances.is_empty()
        || !app_config.llm.model.trim().is_empty();
    if !has_model_config {
        return ("missing", "run `morphz setup`".to_string(), None);
    }
    let explicit_provider = app_config.llm.provider.as_deref();
    match morphz::provider::routing::RoutedClient::validate_configured_primary(app_config) {
        Ok((selected, account_id)) => (
            "ok",
            format!(
                "{}/{} ({})",
                selected.id,
                selected.model,
                selected.protocol.as_str()
            ),
            Some((selected.id, account_id)),
        ),
        Err(error) => (
            "error",
            match explicit_provider {
                Some(provider) => format!("{provider}: {error}"),
                None => error.to_string(),
            },
            None,
        ),
    }
}

async fn doctor_provider_summary_for_runtime(
    runtime: &MorphzRuntime,
    app_config: &config::AppConfig,
) -> (&'static str, String) {
    let has_model_config = app_config.llm.provider.is_some()
        || !app_config.model_routes.is_empty()
        || !app_config.provider_instances.is_empty()
        || !app_config.llm.model.trim().is_empty();
    if !has_model_config {
        return ("missing", "run `morphz setup`".to_string());
    }
    let explicit_provider = app_config.llm.provider.as_deref();
    match runtime.validate_primary_provider(app_config).await {
        Ok((selected, _account_id)) => (
            "ok",
            format!(
                "{}/{} ({})",
                selected.id,
                selected.model,
                selected.protocol.as_str()
            ),
        ),
        Err(error) => (
            "error",
            match explicit_provider {
                Some(provider) => format!("{provider}: {error}"),
                None => error.to_string(),
            },
        ),
    }
}

#[cfg_attr(not(test), allow(dead_code))]
fn doctor_provider_summary(app_config: &config::AppConfig) -> (&'static str, String) {
    let (status, summary, _) = doctor_provider_summary_with_account(app_config);
    (status, summary)
}

async fn doctor(
    runtime: &MorphzRuntime,
    app_config: &config::AppConfig,
    invocation: &Invocation,
) -> Result<(), AppError> {
    let workspace = std::fs::canonicalize(&app_config.permissions.workspace_root)?;
    let storage = runtime.storage_label();
    let (sandbox_mode, approval_policy, reviewer) = app_config.permissions.preset();
    let native_sandbox = NativeSandbox::for_current_platform().report();
    let native_status = match native_sandbox.status {
        EnforcementStatus::Enforced => "ok",
        EnforcementStatus::Pending => "pending",
        EnforcementStatus::Unavailable => "missing",
    };
    let (provider_status, provider_summary) =
        doctor_provider_summary_for_runtime(runtime, app_config).await;
    let tools = runtime.tool_names();
    let failures = doctor_failures(sandbox_mode, native_sandbox.status, provider_status);

    if json_output(invocation) {
        println!(
            "{}",
            serde_json::to_string_pretty(&serde_json::json!({
                "storage": { "status": "ok", "backend": storage },
                "workspace": { "status": "ok", "path": workspace },
                "sandbox": {
                    "status": "ok",
                    "mode": format!("{sandbox_mode:?}"),
                    "approval": format!("{approval_policy:?}"),
                    "reviewer": format!("{reviewer:?}"),
                },
                "native_sandbox": {
                    "status": native_status,
                    "backend": native_sandbox.backend.as_str(),
                    "notes": native_sandbox.notes,
                },
                "provider": {
                    "status": provider_status,
                    "summary": provider_summary,
                },
                "tools": { "status": "ok", "names": tools },
            }))?
        );
    } else {
        println!("[ok] storage: {storage}");
        println!("[ok] workspace: {}", workspace.display());
        println!(
            "[ok] sandbox: {:?}, approval: {:?}",
            sandbox_mode, approval_policy
        );
        println!(
            "[{native_status}] native sandbox backend: {} ({})",
            native_sandbox.backend.as_str(),
            native_sandbox.notes.join("; ")
        );
        println!("[{provider_status}] provider: {provider_summary}");
        println!("[ok] tools: {}", tools.join(", "));
    }

    if failures.is_empty() {
        Ok(())
    } else {
        Err(format!("Morphz diagnostics failed: {}", failures.join("; ")).into())
    }
}

fn doctor_failures(
    sandbox_mode: SandboxMode,
    native_status: EnforcementStatus,
    provider_status: &str,
) -> Vec<&'static str> {
    let mut failures = Vec::new();
    if sandbox_mode != SandboxMode::DangerFullAccess && native_status != EnforcementStatus::Enforced
    {
        failures.push("native sandbox is unavailable");
    }
    if provider_status != "ok" {
        failures.push("model provider is not ready");
    }
    failures
}

async fn run_once(
    runtime: MorphzRuntime,
    session: SessionHandle,
    prompt: String,
    harness: Option<ExactHarnessRef>,
) -> Result<(), AppError> {
    let session_id = session.id().to_string();
    let sdk = MorphzSdk::new(runtime.clone());
    let principal = sdk.default_principal();
    let mut events = runtime.subscribe("*", 256);
    let mut durable_changes = runtime.subscribe_event_changes()?;
    let receipt = sdk
        .send_message(
            &principal,
            SendMessageCommand {
                initial_posture: None,
                write_roots: Vec::new(),
                response_annotations: None,
                input_destination: None,
                session_id: session_id.clone(),
                text: prompt,
                actor: "User".to_string(),
                client_message_id: Some(generated_id("cli")),
                attachments: Vec::new(),
                staged_attachment_ids: Vec::new(),
                references: Vec::new(),
                harness,
                dispatch_mode: None,
                model_alias: None,
                reasoning_effort: None,
                target_id: None,
            },
        )
        .await?;
    let root_turn_id = receipt.event_id;
    let mut observed_event_ids = RecentConsoleEventIds::default();
    let mut durable_sequence = 0_u64;
    let mut pending_durable_drain = true;
    let mut pending_delivery = false;
    loop {
        if pending_durable_drain {
            pending_durable_drain = false;
            loop {
                let prev_seq = durable_sequence;
                let terminal_events = runtime
                    .query_events(QueryFilter {
                        session_id: Some(session_id.clone()),
                        root_turn_id: Some(root_turn_id.clone()),
                        after_sequence: Some(prev_seq),
                        top_k: Some(256),
                        ..Default::default()
                    })
                    .await?;
                let fetched = terminal_events.len();
                for event in terminal_events {
                    if let Some(sequence) = event.sequence {
                        durable_sequence = durable_sequence.max(sequence);
                    }
                    if event.topic == "runtime/thread_result" {
                        pending_delivery = true;
                    }
                    if !observed_event_ids.insert(event.id.clone()) {
                        continue;
                    }
                    let Some((event_session, text, kind)) = console_message_from_event(&event)
                    else {
                        continue;
                    };
                    if event_session != session_id {
                        continue;
                    }
                    match kind {
                        ConsoleMessageKind::Final => {
                            println!("{text}");
                            return Ok(());
                        }
                        ConsoleMessageKind::NoReply => return Ok(()),
                        ConsoleMessageKind::Message => print_agent_message(&text),
                        ConsoleMessageKind::Coordination => print_session_coordination(&text),
                        ConsoleMessageKind::Progress => {
                            if !text.trim().is_empty() {
                                eprintln!("[Agent 进度] {text}");
                            }
                        }
                        ConsoleMessageKind::ToolCall => eprintln!("{text}"),
                        ConsoleMessageKind::Approval => {
                            let mut stdin = std::io::stdin().lock();
                            let mut stderr = std::io::stderr();
                            prompt_for_human_approval(&text, &runtime, &mut stdin, &mut stderr)
                                .await
                                .map_err(|error| format!("审批失败: {error}"))?;
                        }
                    }
                }
                if fetched < 256 || durable_sequence <= prev_seq {
                    break;
                }
            }
            // A committed group reply has its own root. If live delivery was
            // missed, follow the original Thread's delivery link, without
            // walking other roots or interpreting a pending result as a reply.
            if pending_delivery {
                if let Some(reply) =
                    committed_console_reply(&runtime, &session_id, &root_turn_id).await?
                {
                    println!("{reply}");
                    return Ok(());
                }
            }
        }
        tokio::select! {
            event = events.recv() => {
                let Some(event) = event else {
                    return Err("Agent 回复通道已关闭".into());
                };
                if !observed_event_ids.insert(event.id.clone()) {
                    continue;
                }
                let Some((event_session, text, kind)) = console_message_from_event(&event) else {
                    continue;
                };
                if event_session != session_id {
                    continue;
                }
                let target = ConsoleTarget::from_event(&event);
                let untargeted_notice = matches!(target, ConsoleTarget::Root(None))
                    && !matches!(kind, ConsoleMessageKind::Final | ConsoleMessageKind::NoReply);
                if !untargeted_notice && !target.matches(&root_turn_id) {
                    continue;
                }
                match kind {
                    ConsoleMessageKind::Final => {
                        println!("{text}");
                        return Ok(());
                    }
                    ConsoleMessageKind::NoReply => return Ok(()),
                    ConsoleMessageKind::Message => print_agent_message(&text),
                    ConsoleMessageKind::Coordination => print_session_coordination(&text),
                    ConsoleMessageKind::Progress => {
                        if !text.trim().is_empty() {
                            eprintln!("[Agent 进度] {text}");
                        }
                    }
                    ConsoleMessageKind::ToolCall => eprintln!("{text}"),
                    ConsoleMessageKind::Approval => {
                        let mut stdin = std::io::stdin().lock();
                        let mut stderr = std::io::stderr();
                        prompt_for_human_approval(&text, &runtime, &mut stdin, &mut stderr)
                            .await
                            .map_err(|error| format!("审批失败: {error}"))?;
                    }
                }
            }
            changed = durable_changes.changed() => {
                if changed.is_err() {
                    return Err("持久事件变更通知通道已关闭".into());
                }
                pending_durable_drain = true;
            }
        }
    }
}

async fn run_interactive(
    runtime: MorphzRuntime,
    session: SessionHandle,
    initial_prompt: Option<String>,
    initial_harness: Option<ExactHarnessRef>,
    reply_wait_notice_secs: u64,
) -> Result<(), AppError> {
    tracing::info!(
        event_code = "app.terminal.started",
        session_id = session.id(),
        "Morphz interactive terminal started"
    );
    tracing::info!(event_code = "app.tools.registered", tools = %runtime.tool_names().join(", "), "Tools registered");
    tracing::info!(
        event_code = "app.terminal.multiline_help",
        "Multiline input: /multi starts, /send submits, /cancel cancels, and exit quits"
    );

    let session_id = session.id().to_string();
    let session_id_clone = session_id.clone();

    let (reply_tx, mut reply_rx) = tokio::sync::mpsc::unbounded_channel::<PendingConsoleMessage>();
    let waiting_for_reply = Arc::new(std::sync::Mutex::new(false));
    let event_waiting_for_reply = Arc::clone(&waiting_for_reply);
    let event_session_id = session_id.clone();
    let mut console_events = runtime.subscribe("*", 256);
    let mut durable_changes = runtime.subscribe_event_changes()?;
    let history = session.events(None).await.unwrap_or_default();
    let durable_sequence = Arc::new(std::sync::atomic::AtomicU64::new(
        history
            .iter()
            .filter_map(|event| event.sequence)
            .max()
            .unwrap_or_default(),
    ));
    let recent_event_ids = Arc::new(std::sync::Mutex::new(RecentConsoleEventIds::default()));
    if let Ok(mut recent) = recent_event_ids.lock() {
        for event in history {
            recent.insert(event.id);
        }
    }
    let local_recent_event_ids = Arc::clone(&recent_event_ids);
    let local_reply_tx = reply_tx.clone();
    tokio::spawn(async move {
        while let Some(event) = console_events.recv().await {
            let fresh = local_recent_event_ids
                .lock()
                .map(|mut recent| recent.insert(event.id.clone()))
                .unwrap_or(true);
            if fresh
                && !forward_console_event(
                    &event,
                    &event_session_id,
                    &event_waiting_for_reply,
                    &local_reply_tx,
                )
            {
                break;
            }
        }
    });

    let durable_runtime = runtime.clone();
    let durable_session_id = session_id.clone();
    let durable_waiting_for_reply = Arc::clone(&waiting_for_reply);
    let durable_recent_event_ids = Arc::clone(&recent_event_ids);
    let durable_reply_tx = reply_tx;
    let durable_sequence_for_task = Arc::clone(&durable_sequence);
    tokio::spawn(async move {
        const INITIAL_RETRY_BACKOFF: std::time::Duration = std::time::Duration::from_millis(100);
        const MAX_RETRY_BACKOFF: std::time::Duration = std::time::Duration::from_secs(5);
        let mut retry_backoff: Option<std::time::Duration> = None;
        let mut durable_notifications_open = true;
        loop {
            loop {
                let prev_seq = durable_sequence_for_task.load(std::sync::atomic::Ordering::Acquire);
                let events = match durable_runtime
                    .query_events(QueryFilter {
                        session_id: Some(durable_session_id.clone()),
                        after_sequence: Some(prev_seq),
                        top_k: Some(256),
                        ..Default::default()
                    })
                    .await
                {
                    Ok(events) => {
                        retry_backoff = None;
                        events
                    }
                    Err(error) => {
                        tracing::warn!(event_code = "app.terminal.durable_tail_failed", %error, "Interactive terminal durable Event tail failed; retaining its cursor for retry");
                        retry_backoff = Some(match retry_backoff {
                            Some(previous) => previous.saturating_mul(2).min(MAX_RETRY_BACKOFF),
                            None => INITIAL_RETRY_BACKOFF,
                        });
                        break;
                    }
                };
                let fetched = events.len();
                for event in events {
                    if let Some(sequence) = event.sequence {
                        durable_sequence_for_task
                            .fetch_max(sequence, std::sync::atomic::Ordering::AcqRel);
                    }
                    let fresh = durable_recent_event_ids
                        .lock()
                        .map(|mut recent| recent.insert(event.id.clone()))
                        .unwrap_or(true);
                    if fresh
                        && !forward_console_event(
                            &event,
                            &durable_session_id,
                            &durable_waiting_for_reply,
                            &durable_reply_tx,
                        )
                    {
                        return;
                    }
                }
                let next_seq = durable_sequence_for_task.load(std::sync::atomic::Ordering::Acquire);
                if fetched < 256 || next_seq <= prev_seq {
                    break;
                }
            }
            let retry_sleep = async {
                match retry_backoff {
                    Some(delay) => tokio::time::sleep(delay).await,
                    None => std::future::pending::<()>().await,
                }
            };
            if retry_backoff.is_none() && !durable_notifications_open {
                tracing::warn!(
                    event_code = "app.terminal.durable_notifications_closed",
                    "Interactive terminal durable change notification stream closed; stopping durable event tail"
                );
                return;
            }
            tokio::select! {
                _ = durable_reply_tx.closed() => return,
                _ = retry_sleep, if retry_backoff.is_some() => {}
                changed = durable_changes.changed(), if durable_notifications_open && retry_backoff.is_none() => {
                    if changed.is_err() {
                        if retry_backoff.is_none() {
                            return;
                        }
                        durable_notifications_open = false;
                    }
                }
            }
        }
    });

    // Listen to stdin synchronously on a blocking thread.
    let console_runtime = runtime.clone();
    let console_session = session;
    tokio::task::spawn_blocking(move || {
        let rt = tokio::runtime::Handle::current();
        let mut msg_counter = 0;
        let mut initial_prompt = initial_prompt;
        let mut initial_harness = initial_harness;
        let stdin = std::io::stdin();
        let mut stdin = stdin.lock();
        // Do not keep a StdoutLock alive while waiting for the Agent. Tracing and
        // tool execution may also write to the process output; retaining the lock
        // across `rt.block_on` can deadlock the attempt that is supposed to
        // produce the reply we are waiting for. `Stdout` locks only per write.
        let mut stdout = std::io::stdout();
        loop {
            let from_argv = initial_prompt.is_some();
            let console_input = if let Some(prompt) = initial_prompt.take() {
                ConsoleInput::SingleLine(prompt)
            } else {
                let _ = write!(stdout, "> ");
                let _ = stdout.flush();
                match read_console_input(&mut stdin, &mut stdout) {
                    Ok(input) => input,
                    Err(e) => {
                        let _ = writeln!(stdout, "\n[stdin 错误] {}，退出 Morphz。", e);
                        std::process::exit(1);
                    }
                }
            };

            let (text, commands_allowed) = match console_input {
                ConsoleInput::Eof => {
                    let _ = writeln!(stdout, "\n[EOF] 退出 Morphz。");
                    std::process::exit(0);
                }
                ConsoleInput::Empty | ConsoleInput::Cancelled => continue,
                ConsoleInput::SingleLine(text) => (text, !from_argv),
                ConsoleInput::Multiline(text) => (text, false),
            };

            if commands_allowed && (text == "exit" || text == "quit") {
                let _ = writeln!(stdout, "退出 Morphz。");
                std::process::exit(0);
            }

            let parts: Vec<&str> = text.split_whitespace().collect();
            if commands_allowed && !parts.is_empty() && parts[0] == "ctx" {
                let sess_id = if parts.len() > 1 {
                    parts[1].to_string()
                } else {
                    session_id_clone.clone()
                };

                let runtime = console_runtime.clone();
                let sess_id_label = sess_id.clone();
                let context_result =
                    rt.block_on(async move { runtime.inspect_session_context(&sess_id).await });
                match context_result {
                    Ok(ctx_state) => {
                        let _ = writeln!(
                            stdout,
                            "--- 动态求值 Context SExpr 状态 (Session: {}) ---",
                            sess_id_label
                        );
                        let _ = writeln!(stdout, "{}", ctx_state);
                        let _ =
                            writeln!(stdout, "--------------------------------------------------");
                    }
                    Err(e) => {
                        let _ = writeln!(stdout, "无法获取 Context: {:?}", e);
                    }
                }
                continue;
            }
            if commands_allowed && parts.first() == Some(&"jobs") {
                match rt.block_on(console_runtime.delegation_page(
                    &morphz::memory::delegation_page::DelegationPageQuery {
                        include_terminal: true,
                        cursor: parts.get(1).copied().map(str::to_string),
                        limit: 100,
                        ..Default::default()
                    },
                )) {
                    Ok(page) if page.delegations.is_empty() => {
                        let _ = writeln!(stdout, "当前没有 Sub Agent 任务。");
                    }
                    Ok(page) => {
                        let _ = writeln!(stdout, "--- Sub Agent 任务 ---");
                        for delegation in &page.delegations {
                            let task = delegation.task.replace('\n', " ");
                            let task_preview = task.chars().take(100).collect::<String>();
                            let _ = writeln!(
                                stdout,
                                "{}  [{}]  {} -> {}  {}",
                                delegation.id,
                                delegation.status.as_str(),
                                delegation.parent_session_id,
                                delegation.child_session_id,
                                task_preview
                            );
                        }
                        if page.has_more {
                            if let Some(cursor) = page.next_cursor.as_deref() {
                                let _ = writeln!(
                                    stdout,
                                    "... 当前页最多显示 {} 条；下一页输入：jobs {cursor}",
                                    page.delegations.len()
                                );
                            }
                        }
                    }
                    Err(error) => {
                        let _ = writeln!(stdout, "无法读取 Sub Agent 任务: {error}");
                    }
                }
                continue;
            }
            if commands_allowed && parts.first() == Some(&"cancel-job") {
                let Some(delegation_id) = parts.get(1) else {
                    let _ = writeln!(stdout, "用法: cancel-job <delegation_id>");
                    continue;
                };
                match rt.block_on(console_runtime.cancel_delegation_tree(delegation_id)) {
                    Ok(cancelled) => {
                        let _ = writeln!(
                            stdout,
                            "已取消 {} 个 Sub Agent 任务（包括递归子任务）。",
                            cancelled.len()
                        );
                    }
                    Err(error) => {
                        let _ = writeln!(stdout, "取消 Sub Agent 失败: {error}");
                    }
                }
                continue;
            }

            msg_counter += 1;

            let Ok(mut waiting) = waiting_for_reply.lock() else {
                let _ = writeln!(stdout, "Console 状态锁已损坏，退出 Morphz。");
                std::process::exit(1);
            };
            while let Ok(PendingConsoleMessage { message, .. }) = reply_rx.try_recv() {
                print_console_notification(&message);
            }
            *waiting = true;
            drop(waiting);

            let client_message_id = format!(
                "cli_{}_{}",
                Utc::now().timestamp_nanos_opt().unwrap_or(0),
                msg_counter
            );
            let sdk = MorphzSdk::new(console_runtime.clone());
            let principal = sdk.default_principal();
            let root_turn_id = match rt.block_on(sdk.send_message(
                &principal,
                SendMessageCommand {
                    initial_posture: None,
                    write_roots: Vec::new(),
                    response_annotations: None,
                    input_destination: None,
                    session_id: console_session.id().to_string(),
                    text,
                    actor: "User-Shafreeck".to_string(),
                    client_message_id: Some(client_message_id),
                    attachments: Vec::new(),
                    staged_attachment_ids: Vec::new(),
                    references: Vec::new(),
                    // `--harness` selects the first real Evaluation, whether
                    // its prompt came from argv or was typed interactively.
                    // Console-only commands above do not consume it.
                    harness: initial_harness.take(),
                    dispatch_mode: None,
                    model_alias: None,
                    reasoning_effort: None,
                    target_id: None,
                },
            )) {
                Ok(receipt) => receipt.event_id,
                Err(error) => {
                    if let Ok(mut waiting) = waiting_for_reply.lock() {
                        *waiting = false;
                    }
                    let _ = writeln!(stdout, "发送消息失败: {error}");
                    continue;
                }
            };

            // Wait for the reply before continuing the loop. Progress notifications are not task
            // timeouts; the user may interrupt the entire process with Ctrl+C at any time.
            let sess_id_to_wait = session_id_clone.clone();
            let notice_interval = (reply_wait_notice_secs > 0)
                .then(|| std::time::Duration::from_secs(reply_wait_notice_secs));
            loop {
                match rt.block_on(wait_for_session_activity(
                    &mut reply_rx,
                    &sess_id_to_wait,
                    &root_turn_id,
                    notice_interval,
                )) {
                    Some(ConsoleWaitOutcome::Final(reply)) => {
                        let _ = writeln!(stdout, "\n{}\n", reply);
                        break;
                    }
                    Some(ConsoleWaitOutcome::NoReply) => break,
                    Some(ConsoleWaitOutcome::Approval(payload)) => {
                        if let Err(error) = rt.block_on(prompt_for_human_approval(
                            &payload,
                            &console_runtime,
                            &mut stdin,
                            &mut stdout,
                        )) {
                            let _ = writeln!(stdout, "[审批失败] {error}");
                        }
                    }
                    None => {
                        let _ = writeln!(stdout, "Agent 回复通道已关闭。");
                        break;
                    }
                }
            }

            if let Ok(mut waiting) = waiting_for_reply.lock() {
                *waiting = false;
                while let Ok(PendingConsoleMessage { message, .. }) = reply_rx.try_recv() {
                    match message.2 {
                        ConsoleMessageKind::Approval => {
                            if let Err(error) = rt.block_on(prompt_for_human_approval(
                                &message.1,
                                &console_runtime,
                                &mut stdin,
                                &mut stdout,
                            )) {
                                let _ = writeln!(stdout, "[审批失败] {error}");
                            }
                        }
                        _ => print_console_notification(&message),
                    }
                }
            }

            std::thread::sleep(std::time::Duration::from_millis(150));
        }
    });

    tokio::select! {
        signal = shutdown_signal() => exit_after_shutdown_signal(signal),
    }

    #[allow(unreachable_code)]
    Ok(())
}

#[derive(Debug, PartialEq, Eq)]
enum ConsoleInput {
    Eof,
    Empty,
    Cancelled,
    SingleLine(String),
    Multiline(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ConsoleMessageKind {
    Final,
    NoReply,
    Message,
    Coordination,
    Progress,
    ToolCall,
    Approval,
}

type ConsoleMessage = (String, String, ConsoleMessageKind);

// Events can arrive before send_message returns its receipt. A direct reply
// belongs to its input root. A scheduled delivery is published on another
// root and explicitly names the completed Threads it covers.
enum ConsoleTarget {
    Root(Option<String>),
    Delivery(Vec<String>),
}

impl ConsoleTarget {
    fn from_event(event: &morphz::event::Event) -> Self {
        let field = |key: &str| event.payload.get(key).and_then(serde_json::Value::as_str);
        if event.topic == "chat/reply" && field("delivery_kind") == Some("thread_delivery") {
            if matches!(event.actor.as_str(), "Runtime-Delivery" | "Agent-Morphz")
                && field("thread_kind") == Some("delivery")
                && field("disposition") == Some("deliver")
            {
                let threads = event
                    .payload
                    .get("covers")
                    .and_then(serde_json::Value::as_array)
                    .and_then(|ids| {
                        ids.iter()
                            .map(|id| id.as_str().map(str::to_owned))
                            .collect()
                    });
                if let Some(threads) = threads {
                    return Self::Delivery(threads);
                }
            }
            return Self::Root(None);
        }
        Self::Root(field("root_turn_id").map(str::to_owned))
    }

    fn matches(&self, input: &str) -> bool {
        match self {
            Self::Root(root) => root.as_deref() == Some(input),
            Self::Delivery(ids) => ids.contains(&morphz::memory::stable_thread_id(input)),
        }
    }
}

async fn committed_console_reply(
    runtime: &MorphzRuntime,
    session_id: &str,
    input: &str,
) -> Result<Option<String>, AppError> {
    let Some(thread) = runtime.session_thread_by_root(session_id, input).await? else {
        return Ok(None);
    };
    let Some(id) = thread.delivery_event_id else {
        return Ok(None);
    };
    let events = runtime
        .query_events(QueryFilter {
            session_id: Some(session_id.to_owned()),
            event_id: Some(id),
            topic: Some("chat/reply".to_owned()),
            top_k: Some(1),
            ..Default::default()
        })
        .await?;
    Ok(events
        .first()
        .filter(|event| ConsoleTarget::from_event(event).matches(input))
        .and_then(console_message_from_event)
        .map(|(_, text, _)| text))
}

struct PendingConsoleMessage {
    target: ConsoleTarget,
    message: ConsoleMessage,
}

#[derive(Default)]
struct RecentConsoleEventIds {
    ids: std::collections::HashSet<String>,
    order: std::collections::VecDeque<String>,
}

impl RecentConsoleEventIds {
    fn insert(&mut self, event_id: String) -> bool {
        const CAPACITY: usize = 16_384;
        if !self.ids.insert(event_id.clone()) {
            return false;
        }
        self.order.push_back(event_id);
        while self.order.len() > CAPACITY {
            if let Some(expired) = self.order.pop_front() {
                self.ids.remove(&expired);
            }
        }
        true
    }
}

fn forward_console_event(
    event: &morphz::event::Event,
    session_id: &str,
    waiting_for_reply: &std::sync::Mutex<bool>,
    reply_tx: &tokio::sync::mpsc::UnboundedSender<PendingConsoleMessage>,
) -> bool {
    let Some(message) = console_message_from_event(event) else {
        return true;
    };
    if message.0 != session_id {
        return true;
    }
    let waiting = waiting_for_reply
        .lock()
        .map(|waiting| *waiting)
        .unwrap_or(true);
    if waiting {
        reply_tx
            .send(PendingConsoleMessage {
                target: ConsoleTarget::from_event(event),
                message,
            })
            .is_ok()
    } else {
        print_idle_console_message(&message);
        true
    }
}

#[derive(Debug, PartialEq, Eq)]
enum ConsoleWaitOutcome {
    Final(String),
    NoReply,
    Approval(String),
}

fn console_message_from_event(event: &morphz::event::Event) -> Option<ConsoleMessage> {
    let session_id = event
        .payload
        .get("session_id")
        .and_then(serde_json::Value::as_str)?
        .to_string();
    match event.topic.as_str() {
        "chat/reply" => Some((
            session_id,
            event
                .payload
                .get("text")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("")
                .to_string(),
            ConsoleMessageKind::Final,
        )),
        "chat/no_reply" => Some((session_id, String::new(), ConsoleMessageKind::NoReply)),
        "chat/outbound_message" => Some((
            session_id,
            event
                .payload
                .get("text")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("")
                .to_string(),
            ConsoleMessageKind::Message,
        )),
        "chat/session_signal" => Some((
            session_id,
            event
                .payload
                .get("text")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("")
                .to_string(),
            ConsoleMessageKind::Coordination,
        )),
        "chat/progress" => Some((
            session_id,
            event
                .payload
                .get("text")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("")
                .to_string(),
            ConsoleMessageKind::Progress,
        )),
        "runtime/tool_calls_selected" => format_tool_call_activity(&event.payload)
            .map(|text| (session_id, text, ConsoleMessageKind::ToolCall)),
        "runtime/approval_requested" => {
            let approval_id = event
                .payload
                .get("approval_id")
                .and_then(serde_json::Value::as_str)?;
            let text = event
                .payload
                .get("text")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("权限请求需要用户决定");
            Some((
                session_id,
                serde_json::json!({
                    "approval_id": approval_id,
                    "text": text,
                })
                .to_string(),
                ConsoleMessageKind::Approval,
            ))
        }
        _ => None,
    }
}

async fn wait_for_session_activity(
    reply_rx: &mut tokio::sync::mpsc::UnboundedReceiver<PendingConsoleMessage>,
    session_id: &str,
    root_turn_id: &str,
    notice_interval: Option<std::time::Duration>,
) -> Option<ConsoleWaitOutcome> {
    let mut notice = notice_interval.map(|period| {
        let start = tokio::time::Instant::now() + period;
        let mut ticks = tokio::time::interval_at(start, period);
        ticks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        (period, ticks)
    });
    loop {
        let PendingConsoleMessage { target, message } = match &mut notice {
            None => reply_rx.recv().await?,
            Some((period, ticks)) => tokio::select! {
                item = reply_rx.recv() => item?,
                _ = ticks.tick() => {
                    let mut stdout = std::io::stdout();
                    let _ = writeln!(
                        stdout,
                        "\n[仍在等待 Agent 或后台任务] 本次已等待约 {} 秒；可按 Ctrl+C 中断。",
                        period.as_secs()
                    );
                    let _ = stdout.flush();
                    continue;
                }
            },
        };
        if message.0 != session_id {
            continue;
        }
        // A detached delegation's callback can finish in the same Session.
        // Only the submitted input's own terminal event ends this wait.
        match message.2 {
            ConsoleMessageKind::Final if target.matches(root_turn_id) => {
                return Some(ConsoleWaitOutcome::Final(message.1));
            }
            ConsoleMessageKind::NoReply if target.matches(root_turn_id) => {
                return Some(ConsoleWaitOutcome::NoReply);
            }
            ConsoleMessageKind::Approval => return Some(ConsoleWaitOutcome::Approval(message.1)),
            _ => print_console_notification(&message),
        }
    }
}

#[cfg(test)]
async fn wait_for_session_reply(
    reply_rx: &mut tokio::sync::mpsc::UnboundedReceiver<PendingConsoleMessage>,
    session_id: &str,
    root_turn_id: &str,
    notice_interval: Option<std::time::Duration>,
) -> Option<String> {
    loop {
        match wait_for_session_activity(reply_rx, session_id, root_turn_id, notice_interval).await?
        {
            ConsoleWaitOutcome::Final(text) => return Some(text),
            ConsoleWaitOutcome::NoReply => return Some(String::new()),
            ConsoleWaitOutcome::Approval(_) => continue,
        }
    }
}

async fn prompt_for_human_approval<R: BufRead, W: Write>(
    payload: &str,
    runtime: &MorphzRuntime,
    reader: &mut R,
    output: &mut W,
) -> Result<(), String> {
    let payload: serde_json::Value =
        serde_json::from_str(payload).map_err(|error| format!("无法解析审批请求: {error}"))?;
    let approval_id = payload
        .get("approval_id")
        .and_then(serde_json::Value::as_str)
        .ok_or("审批请求缺少 approval_id")?;
    let text = payload
        .get("text")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("权限请求需要用户决定");
    writeln!(output, "\n[需要审批]\n{text}")
        .map_err(|error| format!("无法显示审批请求: {error}"))?;
    loop {
        write!(
            output,
            "选择授权范围：[1] 仅一次 [t] 线程 [o] 目标 [s] 会话 [n] 拒绝 "
        )
        .map_err(|error| format!("无法显示审批提示: {error}"))?;
        output
            .flush()
            .map_err(|error| format!("无法刷新审批提示: {error}"))?;
        let mut line = String::new();
        if reader
            .read_line(&mut line)
            .map_err(|error| format!("无法读取审批决定: {error}"))?
            == 0
        {
            return Err("审批输入通道已关闭".to_string());
        }
        let choice = match parse_terminal_approval_input(&line) {
            Ok(Some(choice)) => choice,
            Ok(None) => {
                writeln!(output, "审批仍在等待；请输入 1、t、o、s 或 n。")
                    .map_err(|error| format!("无法显示审批提示: {error}"))?;
                continue;
            }
            Err(()) => {
                writeln!(output, "请输入 1、t、o、s 或 n。")
                    .map_err(|error| format!("无法显示审批提示: {error}"))?;
                continue;
            }
        };
        return match choice {
            TerminalApprovalChoice::Once => {
                runtime
                    .decide_approval(
                        approval_id,
                        ApprovalDecision::AllowOnce {
                            rationale: "用户通过本地终端仅允许本次操作".to_string(),
                            risk_tags: vec!["human-approved".to_string()],
                        },
                    )
                    .await
            }
            TerminalApprovalChoice::Thread => {
                runtime
                    .allow_approval_capability_scope(
                        approval_id,
                        CapabilityLeaseScope::Thread,
                        "用户通过本地终端允许当前线程复用这项能力".to_string(),
                    )
                    .await
            }
            TerminalApprovalChoice::Objective => {
                runtime
                    .allow_approval_capability_scope(
                        approval_id,
                        CapabilityLeaseScope::Objective,
                        "用户通过本地终端允许当前目标复用这项能力".to_string(),
                    )
                    .await
            }
            TerminalApprovalChoice::Session => {
                runtime
                    .allow_approval_capability_scope(
                        approval_id,
                        CapabilityLeaseScope::Session,
                        "用户通过本地终端允许当前会话复用这项能力".to_string(),
                    )
                    .await
            }
            TerminalApprovalChoice::Deny => {
                runtime
                    .decide_approval(
                        approval_id,
                        ApprovalDecision::Deny {
                            rationale: "用户通过本地终端拒绝本次操作".to_string(),
                            risk_tags: vec!["human-denied".to_string()],
                        },
                    )
                    .await
            }
        };
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TerminalApprovalChoice {
    Once,
    Thread,
    Objective,
    Session,
    Deny,
}

fn parse_terminal_approval_input(input: &str) -> Result<Option<TerminalApprovalChoice>, ()> {
    match input.trim().to_ascii_lowercase().as_str() {
        "" => Ok(None),
        "1" | "y" | "yes" | "once" | "allow" | "approve" => Ok(Some(TerminalApprovalChoice::Once)),
        "t" | "thread" => Ok(Some(TerminalApprovalChoice::Thread)),
        "o" | "objective" => Ok(Some(TerminalApprovalChoice::Objective)),
        "s" | "session" => Ok(Some(TerminalApprovalChoice::Session)),
        "n" | "no" | "deny" | "reject" => Ok(Some(TerminalApprovalChoice::Deny)),
        _ => Err(()),
    }
}

fn print_agent_progress(text: &str) {
    if !text.trim().is_empty() {
        let mut stdout = std::io::stdout();
        let _ = writeln!(stdout, "\n[Agent 进度] {}", text);
        let _ = stdout.flush();
    }
}

fn print_agent_message(text: &str) {
    if !text.trim().is_empty() {
        let mut stdout = std::io::stdout();
        let _ = writeln!(stdout, "\n{}", text);
        let _ = stdout.flush();
    }
}

fn print_session_coordination(text: &str) {
    if !text.trim().is_empty() {
        let mut stdout = std::io::stdout();
        let _ = writeln!(stdout, "\n[Session coordination] {}", text);
        let _ = stdout.flush();
    }
}

fn print_console_notification(message: &ConsoleMessage) {
    match message.2 {
        ConsoleMessageKind::Final | ConsoleMessageKind::Message => print_agent_message(&message.1),
        ConsoleMessageKind::Coordination => print_session_coordination(&message.1),
        ConsoleMessageKind::NoReply => {}
        ConsoleMessageKind::Progress => print_agent_progress(&message.1),
        ConsoleMessageKind::ToolCall => print_tool_call_activity(&message.1),
        ConsoleMessageKind::Approval => {
            let mut stdout = std::io::stdout();
            let _ = writeln!(stdout, "\n[需要审批] {}", message.1);
            let _ = stdout.flush();
        }
    }
}

fn print_idle_console_message(message: &ConsoleMessage) {
    print_console_notification(message);
    if !matches!(message.2, ConsoleMessageKind::NoReply) {
        let mut stdout = std::io::stdout();
        let _ = write!(stdout, "> ");
        let _ = stdout.flush();
    }
}

fn print_tool_call_activity(text: &str) {
    if !text.trim().is_empty() {
        let mut stdout = std::io::stdout();
        let _ = writeln!(stdout, "\n{}", text);
        let _ = stdout.flush();
    }
}

fn format_tool_call_activity(
    payload: &serde_json::Map<String, serde_json::Value>,
) -> Option<String> {
    let calls = payload
        .get("calls")
        .and_then(serde_json::Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or_default();
    let deduplicated = payload
        .get("deduplicated_count")
        .and_then(serde_json::Value::as_u64)
        .unwrap_or(0);
    let rejected = payload
        .get("rejected_count")
        .and_then(serde_json::Value::as_u64)
        .unwrap_or(0);
    if calls.is_empty() && deduplicated == 0 && rejected == 0 {
        return None;
    }

    let mut sections = Vec::new();
    for (index, call) in calls.iter().enumerate() {
        let name = call
            .get("name")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("<unknown>");
        let id = call
            .get("id")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("<missing>");
        let arguments = call
            .get("arguments")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("{}");
        sections.push(format!(
            "[工具调用 {}/{}] {}  (call_id={})\n参数:\n{}",
            index + 1,
            calls.len(),
            name,
            id,
            arguments
        ));
    }

    if deduplicated > 0 {
        sections.push(format!(
            "[Runtime] 已去重 {} 个重复的 context_tx 调用。",
            deduplicated
        ));
    }
    if rejected > 0 {
        let status = payload
            .get("rejection_status")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("rejected");
        sections.push(format!(
            "[Runtime] 已拒绝 {} 个未执行的 context_tx 调用（{}）。",
            rejected, status
        ));
    }
    Some(sections.join("\n\n"))
}

fn read_console_input<R: BufRead, W: Write>(
    reader: &mut R,
    output: &mut W,
) -> std::io::Result<ConsoleInput> {
    let mut line = String::new();
    if reader.read_line(&mut line)? == 0 {
        return Ok(ConsoleInput::Eof);
    }

    let line = trim_line_ending(&line);
    if line.trim() != "/multi" {
        let text = line.trim();
        return Ok(if text.is_empty() {
            ConsoleInput::Empty
        } else {
            ConsoleInput::SingleLine(text.to_string())
        });
    }

    writeln!(
        output,
        "[多行模式] 单独输入 /send 发送，或输入 /cancel 取消。"
    )?;
    let mut lines = Vec::new();
    loop {
        write!(output, "... ")?;
        output.flush()?;

        let mut next = String::new();
        if reader.read_line(&mut next)? == 0 {
            return Ok(ConsoleInput::Eof);
        }
        let next = trim_line_ending(&next);
        match next.trim() {
            "/send" => {
                let text = lines.join("\n");
                return Ok(if text.trim().is_empty() {
                    ConsoleInput::Empty
                } else {
                    ConsoleInput::Multiline(text)
                });
            }
            "/cancel" => {
                writeln!(output, "[多行模式] 已取消。")?;
                return Ok(ConsoleInput::Cancelled);
            }
            _ => lines.push(next.to_string()),
        }
    }
}

fn trim_line_ending(line: &str) -> &str {
    line.strip_suffix("\r\n")
        .or_else(|| line.strip_suffix('\n'))
        .unwrap_or(line)
}

/// Waits for Ctrl+C or SIGTERM.
fn generate_dashboard_token() -> Result<String, AppError> {
    let mut bytes = [0_u8; 32];
    getrandom::fill(&mut bytes).map_err(|error| format!("操作系统随机数生成失败: {error}"))?;
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut token = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        token.push(HEX[usize::from(byte >> 4)] as char);
        token.push(HEX[usize::from(byte & 0x0f)] as char);
    }
    Ok(token)
}

fn dashboard_browser_url(bind: &str, token: &str) -> Result<String, AppError> {
    dashboard_browser_url_at(bind, token, "/")
}

fn dashboard_setup_browser_url(bind: &str, token: &str) -> Result<String, AppError> {
    dashboard_browser_url_at(bind, token, "/providers/setup")
}

fn dashboard_browser_url_at(bind: &str, token: &str, path: &str) -> Result<String, AppError> {
    let address: std::net::SocketAddr = bind.parse()?;
    let host = match address.ip() {
        std::net::IpAddr::V4(ip) if ip.is_unspecified() => "127.0.0.1".to_string(),
        std::net::IpAddr::V4(ip) => ip.to_string(),
        std::net::IpAddr::V6(ip) if ip.is_unspecified() => "[::1]".to_string(),
        std::net::IpAddr::V6(ip) => format!("[{ip}]"),
    };
    Ok(format!(
        "http://{host}:{}{path}#token={token}",
        address.port()
    ))
}

fn open_dashboard_browser(url: &str) -> std::io::Result<()> {
    #[cfg(target_os = "macos")]
    let mut command = {
        let mut command = std::process::Command::new("open");
        command.arg(url);
        command
    };

    #[cfg(target_os = "linux")]
    let mut command = {
        let mut command = std::process::Command::new("xdg-open");
        command.arg(url);
        command
    };

    #[cfg(target_os = "windows")]
    let mut command = {
        let mut command = std::process::Command::new("cmd");
        command.args(["/C", "start", ""]).arg(url);
        command
    };

    #[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
    return Err(std::io::Error::new(
        std::io::ErrorKind::Unsupported,
        "当前平台没有默认浏览器启动适配器",
    ));

    #[cfg(any(target_os = "macos", target_os = "linux", target_os = "windows"))]
    {
        command.spawn().map(|_| ())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ShutdownSignal {
    Interrupt,
    #[cfg(unix)]
    Terminate,
    #[cfg(unix)]
    Hangup,
}

impl ShutdownSignal {
    fn as_str(self) -> &'static str {
        match self {
            Self::Interrupt => "SIGINT",
            #[cfg(unix)]
            Self::Terminate => "SIGTERM",
            #[cfg(unix)]
            Self::Hangup => "SIGHUP",
        }
    }
}

/// Do not make process shutdown depend on Tokio joining arbitrary blocking work.
/// Native credential APIs and terminal reads can wait indefinitely, and Tokio's
/// Runtime destructor otherwise waits forever for its blocking pool.
struct PersistentShutdown {
    #[cfg(unix)]
    sigint: Option<tokio::signal::unix::Signal>,
    #[cfg(unix)]
    sigterm: Option<tokio::signal::unix::Signal>,
    #[cfg(unix)]
    sighup: Option<tokio::signal::unix::Signal>,
    #[cfg(windows)]
    ctrl_c: Option<tokio::signal::windows::CtrlC>,
}

impl PersistentShutdown {
    fn install() -> Self {
        #[cfg(unix)]
        {
            Self {
                sigint: tokio::signal::unix::signal(tokio::signal::unix::SignalKind::interrupt())
                    .ok(),
                sigterm: tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
                    .ok(),
                sighup: tokio::signal::unix::signal(tokio::signal::unix::SignalKind::hangup()).ok(),
            }
        }
        #[cfg(windows)]
        {
            Self {
                ctrl_c: tokio::signal::windows::ctrl_c().ok(),
            }
        }
        #[cfg(all(not(unix), not(windows)))]
        {
            Self {}
        }
    }

    async fn recv(&mut self) -> ShutdownSignal {
        #[cfg(unix)]
        {
            let wait_int = async {
                match self.sigint.as_mut() {
                    Some(signal) => {
                        signal.recv().await;
                    }
                    None => std::future::pending::<()>().await,
                }
            };
            let wait_term = async {
                match self.sigterm.as_mut() {
                    Some(signal) => {
                        signal.recv().await;
                    }
                    None => std::future::pending::<()>().await,
                }
            };
            let wait_hup = async {
                match self.sighup.as_mut() {
                    Some(signal) => {
                        signal.recv().await;
                    }
                    None => std::future::pending::<()>().await,
                }
            };
            tokio::select! {
                _ = wait_int => ShutdownSignal::Interrupt,
                _ = wait_term => ShutdownSignal::Terminate,
                _ = wait_hup => ShutdownSignal::Hangup,
            }
        }
        #[cfg(windows)]
        {
            match self.ctrl_c.as_mut() {
                Some(signal) => {
                    signal.recv().await;
                }
                None => std::future::pending::<()>().await,
            }
            ShutdownSignal::Interrupt
        }
        #[cfg(all(not(unix), not(windows)))]
        {
            let _ = tokio::signal::ctrl_c().await;
            ShutdownSignal::Interrupt
        }
    }
}

fn exit_if_setup_terminated(error: &(dyn std::error::Error + 'static)) -> Option<ShutdownSignal> {
    morphz::setup::setup_terminated_signal(error).map(|signal| match signal {
        "SIGINT" => ShutdownSignal::Interrupt,
        #[cfg(unix)]
        "SIGTERM" => ShutdownSignal::Terminate,
        #[cfg(unix)]
        "SIGHUP" => ShutdownSignal::Hangup,
        _ => ShutdownSignal::Interrupt,
    })
}

fn exit_after_shutdown_signal(signal: ShutdownSignal) -> ! {
    tracing::info!(
        event_code = "app.shutdown.signal_received",
        signal = signal.as_str(),
        "Shutdown signal received; terminating Morphz without waiting for blocking workers"
    );
    std::process::exit(0)
}

fn exit_aborted_by_shutdown_signal(signal: ShutdownSignal) -> ! {
    let code = match signal {
        ShutdownSignal::Interrupt => 130,
        #[cfg(unix)]
        ShutdownSignal::Terminate => 143,
        #[cfg(unix)]
        ShutdownSignal::Hangup => 129,
    };
    tracing::info!(
        event_code = "app.shutdown.signal_aborted",
        signal = signal.as_str(),
        exit_code = code,
        "Shutdown signal aborted active flow; exiting with signal code"
    );
    std::process::exit(code)
}

async fn shutdown_signal() -> ShutdownSignal {
    use tokio::signal;

    let ctrl_c = async {
        signal::ctrl_c()
            .await
            .expect("failed to install Ctrl+C handler");
        ShutdownSignal::Interrupt
    };

    #[cfg(unix)]
    let terminate = async {
        signal::unix::signal(signal::unix::SignalKind::terminate())
            .expect("failed to install SIGTERM handler")
            .recv()
            .await;
        ShutdownSignal::Terminate
    };

    #[cfg(not(unix))]
    let terminate = std::future::pending::<ShutdownSignal>();

    #[cfg(unix)]
    let hangup = async {
        signal::unix::signal(signal::unix::SignalKind::hangup())
            .expect("failed to install SIGHUP handler")
            .recv()
            .await;
        ShutdownSignal::Hangup
    };

    #[cfg(not(unix))]
    let hangup = std::future::pending::<ShutdownSignal>();

    tokio::select! {
        signal = ctrl_c => signal,
        signal = terminate => signal,
        signal = hangup => signal,
    }
}

#[cfg(test)]
mod tests {
    use super::{
        apply_cli_config, apply_default_workspace_policy, apply_default_workspace_policy_at,
        bootstrap_config_language, build_client, command_needs_llm, console_message_from_event,
        create_session_command, dashboard_browser_url, dashboard_setup_browser_url,
        doctor_failures, ensure_cli_identity_records, format_tool_call_activity,
        generate_dashboard_token, host_sensitive_paths, parse_terminal_approval_input,
        read_console_input, resolve_resumed_session, runtime_control_plane_paths,
        select_or_create_console_session, setup_environment_is_headless_for,
        should_run_first_time_setup_with_terminal, should_use_tui_with_terminal,
        validate_coding_eval_storage_isolation, wait_for_session_reply, ConsoleInput,
        ConsoleMessageKind, OfflineClient, TerminalApprovalChoice,
    };
    use morphz::cli::morphz_command_line_parser;
    use morphz::config::{AppConfig, ResolvedConfig, TuiTheme};
    use morphz::event::Event;
    use morphz::i18n::UiLanguage;
    use morphz::llm::{Client, ReasoningEffort};
    use morphz::memory::{NewAgent, NewCognitiveContext, NewSession, SessionMountKind};
    use morphz::permission::{ApprovalPolicy, PermissionMode, ReviewerKind, SandboxMode};
    use morphz::runtime::{MorphzRuntime, RuntimeIdentity};
    use morphz::sandbox::EnforcementStatus;
    use std::collections::BTreeMap;
    use std::io::Cursor;
    use std::path::Path;
    use std::sync::Arc;
    use std::time::Duration;

    fn default_resolved_config() -> ResolvedConfig {
        ResolvedConfig {
            config: AppConfig::default(),
            layers: Vec::new(),
            sources: BTreeMap::new(),
            source_history: BTreeMap::new(),
            warnings: Vec::new(),
        }
    }

    #[test]
    fn default_workspace_does_not_expose_morphz_control_plane_siblings() {
        let paths = runtime_control_plane_paths(Path::new("/home/person/.morphz"));
        assert!(paths.contains(&Path::new("/home/person/.morphz/.env").to_path_buf()));
        assert!(
            paths.contains(&Path::new("/home/person/.morphz/managed-secrets.json").to_path_buf())
        );
        assert!(paths.contains(&Path::new("/home/person/.morphz/profiles").to_path_buf()));
        assert!(paths.contains(&Path::new("/home/person/.morphz/edge").to_path_buf()));
        assert!(!paths.contains(&Path::new("/home/person/.morphz/workspace").to_path_buf()));
    }

    #[test]
    fn host_sensitive_paths_are_explicit_and_require_no_discovery() {
        let paths = host_sensitive_paths(Path::new("/home/person"));
        assert!(paths.contains(&Path::new("/home/person/.ssh").to_path_buf()));
        assert!(paths.contains(&Path::new("/home/person/.env.local").to_path_buf()));
        assert!(paths
            .iter()
            .all(|path| !path.to_string_lossy().contains('*')));
    }

    #[test]
    fn persistent_service_commands_use_the_host_owned_default_workspace() {
        let parser = morphz_command_line_parser();
        for arguments in [
            vec!["serve"],
            vec!["dashboard"],
            vec!["setup"],
            vec!["edge", "run"],
        ] {
            let invocation = parser.clone().parse(arguments).unwrap();
            let mut resolved = default_resolved_config();

            apply_default_workspace_policy_at(
                &invocation,
                Path::new("/launch/project"),
                Path::new("/home/person/.morphz/workspace"),
                &mut resolved,
            );

            assert_eq!(
                resolved.config.permissions.workspace_root,
                "/home/person/.morphz/workspace"
            );
            assert!(!resolved
                .config
                .permissions
                .write_roots
                .iter()
                .any(|root| root == "/launch/project"));
        }
    }

    #[test]
    fn foreground_commands_keep_launch_directory_and_persistent_workspace_writable() {
        let parser = morphz_command_line_parser();
        for invocation in [
            parser.clone().parse(std::iter::empty::<&str>()).unwrap(),
            parser.clone().parse(["exec", "hello"]).unwrap(),
        ] {
            let mut resolved = default_resolved_config();
            apply_default_workspace_policy_at(
                &invocation,
                Path::new("/launch/project"),
                Path::new("/home/person/.morphz/workspace"),
                &mut resolved,
            );

            assert_eq!(
                resolved.config.permissions.workspace_root,
                "/launch/project"
            );
            assert_eq!(
                resolved.config.permissions.write_roots,
                ["/home/person/.morphz/workspace"]
            );
        }
    }

    #[test]
    fn explicit_workspace_and_additional_root_sources_are_not_hidden_by_defaults() {
        let parser = morphz_command_line_parser();
        let foreground = parser.parse(std::iter::empty::<&str>()).unwrap();
        let mut explicit = default_resolved_config();
        explicit.config.permissions.workspace_root = "/configured/workspace".to_string();
        explicit.mark_source("permissions.workspace_root", "explicit:test");
        apply_default_workspace_policy(&foreground, Path::new("/launch/project"), &mut explicit)
            .unwrap();
        assert_eq!(
            explicit.config.permissions.workspace_root,
            "/configured/workspace"
        );
        assert!(explicit.config.permissions.write_roots.is_empty());

        let mut with_added_root = default_resolved_config();
        with_added_root
            .config
            .permissions
            .write_roots
            .push("/data/shared".to_string());
        with_added_root.mark_source("permissions.write_roots", "cli:--add-dir");
        apply_default_workspace_policy_at(
            &foreground,
            Path::new("/launch/project"),
            Path::new("/home/person/.morphz/workspace"),
            &mut with_added_root,
        );
        assert_eq!(
            with_added_root.config.permissions.write_roots,
            ["/data/shared", "/home/person/.morphz/workspace"]
        );
        assert_eq!(
            with_added_root.source_for("permissions.write_roots"),
            "cli:--add-dir"
        );
    }
    #[test]
    fn coding_eval_sqlite_requires_an_explicit_isolated_database() {
        assert!(validate_coding_eval_storage_isolation(
            true,
            morphz::config::StorageBackend::Sqlite,
            None,
        )
        .is_err());
        assert!(validate_coding_eval_storage_isolation(
            true,
            morphz::config::StorageBackend::Sqlite,
            Some("/tmp/terminal-bench-run/morphz.db"),
        )
        .is_ok());
        assert!(validate_coding_eval_storage_isolation(
            true,
            morphz::config::StorageBackend::Postgres,
            None,
        )
        .is_ok());
        assert!(validate_coding_eval_storage_isolation(
            false,
            morphz::config::StorageBackend::Sqlite,
            None,
        )
        .is_ok());
    }

    #[test]
    fn tui_is_default_only_for_interactive_conversations_and_can_be_overridden() {
        let parser = morphz_command_line_parser();
        assert!(
            should_use_tui_with_terminal(&parser.parse(["hello"]).unwrap(), true, false).unwrap()
        );
        assert!(
            !should_use_tui_with_terminal(&parser.parse(["hello"]).unwrap(), false, false).unwrap()
        );
        assert!(should_use_tui_with_terminal(
            &parser.parse(["--tui", "hello"]).unwrap(),
            false,
            false
        )
        .unwrap());
        assert!(!should_use_tui_with_terminal(
            &parser.parse(["--plain", "hello"]).unwrap(),
            true,
            false
        )
        .unwrap());
        assert!(!should_use_tui_with_terminal(
            &parser.parse(["exec", "hello"]).unwrap(),
            true,
            false
        )
        .unwrap());
        assert!(parser.parse(["--tui", "--plain"]).is_err());

        let setup = parser.parse(["setup"]).unwrap();
        assert!(!should_use_tui_with_terminal(&setup, true, false).unwrap());
        assert!(should_use_tui_with_terminal(&setup, true, true).unwrap());
        let setup_no_open = parser.parse(["setup", "--no-open"]).unwrap();
        assert!(!should_use_tui_with_terminal(&setup_no_open, true, true).unwrap());
        let setup_tui = parser.parse(["setup", "--tui"]).unwrap();
        assert!(should_use_tui_with_terminal(&setup_tui, false, true).unwrap());
        let setup_plain = parser.parse(["setup", "--plain"]).unwrap();
        assert!(should_use_tui_with_terminal(&setup_plain, true, true).is_err());
        assert!(parser.parse(["setup", "--tui", "--no-open"]).is_err());
        assert!(parser
            .parse(["setup", "--tui", "--bind=127.0.0.1:9090"])
            .is_err());
    }

    #[test]
    fn setup_environment_detects_ssh_and_headless_linux() {
        assert!(setup_environment_is_headless_for(
            "linux", false, false, false
        ));
        assert!(!setup_environment_is_headless_for(
            "linux", false, true, false
        ));
        assert!(!setup_environment_is_headless_for(
            "linux", false, false, true
        ));
        assert!(setup_environment_is_headless_for(
            "macos", true, false, false
        ));
        assert!(!setup_environment_is_headless_for(
            "macos", false, false, false
        ));
    }

    #[test]
    fn doctor_fails_when_required_runtime_boundaries_are_missing() {
        assert!(doctor_failures(
            SandboxMode::WorkspaceWrite,
            EnforcementStatus::Enforced,
            "ok"
        )
        .is_empty());
        assert_eq!(
            doctor_failures(
                SandboxMode::WorkspaceWrite,
                EnforcementStatus::Unavailable,
                "missing"
            ),
            vec![
                "native sandbox is unavailable",
                "model provider is not ready"
            ]
        );
        assert!(doctor_failures(
            SandboxMode::DangerFullAccess,
            EnforcementStatus::Unavailable,
            "ok"
        )
        .is_empty());
    }

    #[test]
    fn first_interactive_conversation_enters_setup_only_without_any_model_selection() {
        let parser = morphz_command_line_parser();
        let bare = parser.parse(std::iter::empty::<&str>()).unwrap();
        let resume = parser.parse(["resume"]).unwrap();
        let exec = parser.parse(["exec", "hello"]).unwrap();
        let mut config = AppConfig::default();

        assert!(should_run_first_time_setup_with_terminal(
            &bare, &config, true
        ));
        assert!(should_run_first_time_setup_with_terminal(
            &resume, &config, true
        ));
        assert!(!should_run_first_time_setup_with_terminal(
            &bare, &config, false
        ));
        assert!(!should_run_first_time_setup_with_terminal(
            &exec, &config, true
        ));

        config.llm.provider = Some("configured".to_string());
        assert!(!should_run_first_time_setup_with_terminal(
            &bare, &config, true
        ));

        config.llm.provider = None;
        config.llm.model = "configured-route".to_string();
        assert!(!should_run_first_time_setup_with_terminal(
            &bare, &config, true
        ));

        config.llm.model.clear();
        config.llm.models.push("configured-model".to_string());
        assert!(!should_run_first_time_setup_with_terminal(
            &bare, &config, true
        ));

        let provider_override = parser.parse(["--provider=custom"]).unwrap();
        config.llm.models.clear();
        assert!(!should_run_first_time_setup_with_terminal(
            &provider_override,
            &config,
            true,
        ));
    }

    #[test]
    fn single_line_input_preserves_prompt_text() {
        let mut input = Cursor::new("  hello Morphz  \n");
        let mut output = Vec::new();

        assert_eq!(
            read_console_input(&mut input, &mut output).unwrap(),
            ConsoleInput::SingleLine("hello Morphz".to_string())
        );
    }

    #[test]
    fn multiline_input_is_returned_as_one_message_with_newlines_preserved() {
        let mut input = Cursor::new(
            "/multi\nBuild a news collector.\n\nRequirements:\n- RSS\n- JSON Feed\n/send\n",
        );
        let mut output = Vec::new();

        assert_eq!(
            read_console_input(&mut input, &mut output).unwrap(),
            ConsoleInput::Multiline(
                "Build a news collector.\n\nRequirements:\n- RSS\n- JSON Feed".to_string()
            )
        );
        assert!(String::from_utf8(output).unwrap().contains("/send"));
    }

    #[test]
    fn multiline_commands_are_preserved_as_message_content() {
        let mut input = Cursor::new("/multi\nctx\nexit\n/send\n");
        let mut output = Vec::new();

        assert_eq!(
            read_console_input(&mut input, &mut output).unwrap(),
            ConsoleInput::Multiline("ctx\nexit".to_string())
        );
    }

    #[test]
    fn multiline_input_can_be_cancelled_or_aborted_by_eof() {
        let mut cancelled = Cursor::new("/multi\nignored\n/cancel\n");
        let mut output = Vec::new();
        assert_eq!(
            read_console_input(&mut cancelled, &mut output).unwrap(),
            ConsoleInput::Cancelled
        );

        let mut eof = Cursor::new("/multi\nincomplete");
        assert_eq!(
            read_console_input(&mut eof, &mut Vec::new()).unwrap(),
            ConsoleInput::Eof
        );
    }

    #[tokio::test]
    async fn wait_notice_never_becomes_a_reply_timeout() {
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(35)).await;
            tx.send(super::PendingConsoleMessage {
                target: super::ConsoleTarget::Root(Some("input".to_string())),
                message: (
                    "session-a".to_string(),
                    "late reply".to_string(),
                    ConsoleMessageKind::Final,
                ),
            })
            .unwrap();
        });

        let reply = tokio::time::timeout(
            Duration::from_millis(250),
            wait_for_session_reply(
                &mut rx,
                "session-a",
                "input",
                Some(Duration::from_millis(10)),
            ),
        )
        .await
        .expect("waiter should remain alive after multiple notice ticks");

        assert_eq!(reply.as_deref(), Some("late reply"));
    }

    #[tokio::test]
    async fn console_wait_matches_only_the_scheduled_delivery_covering_the_submitted_thread() {
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let waiting = std::sync::Mutex::new(true);
        let mine = morphz::memory::stable_thread_id("input");
        for (i, (actor, session, covers)) in [
            (
                "Runtime-Delivery",
                "session-a",
                serde_json::json!(["other"]),
            ),
            ("Runtime-Delivery", "session-b", serde_json::json!([mine])),
            ("User", "session-a", serde_json::json!([mine])),
            (
                "Runtime-Delivery",
                "session-a",
                serde_json::json!([null, mine]),
            ),
            (
                "Runtime-Delivery",
                "session-a",
                serde_json::json!(["other", mine]),
            ),
        ]
        .into_iter()
        .enumerate()
        {
            let event = Event::new(
                format!("delivery_reply_{i}"),
                actor.into(),
                "agent_call".into(),
                "chat/reply".into(),
                serde_json::json!({
                    "session_id": session, "text": format!("reply-{i}"),
                    "root_turn_id": format!("delivery_reply_{i}"),
                    "delivery_kind":"thread_delivery", "thread_kind":"delivery",
                    "disposition":"deliver", "covers":covers,
                })
                .as_object()
                .unwrap()
                .clone(),
            );
            assert!(super::forward_console_event(
                &event,
                "session-a",
                &waiting,
                &tx
            ));
        }
        drop(tx);
        let reply = wait_for_session_reply(&mut rx, "session-a", "input", None).await;
        assert_eq!(reply.as_deref(), Some("reply-4"));
    }

    #[tokio::test]
    async fn console_wait_ignores_a_sibling_terminal_even_before_input_receipt() {
        for interval in [None, Some(Duration::from_secs(5))] {
            let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
            let waiting = std::sync::Mutex::new(true);
            for (i, (topic, root)) in [
                ("chat/no_reply", "delegation_result_1"),
                ("chat/reply", "parallel"),
                ("chat/no_reply", ""),
                ("chat/reply", "input"),
            ]
            .into_iter()
            .enumerate()
            {
                let mut fields = serde_json::Map::from_iter([
                    ("session_id".to_string(), serde_json::json!("session-a")),
                    ("text".to_string(), serde_json::json!(root)),
                ]);
                if !root.is_empty() {
                    fields.insert("root_turn_id".to_string(), serde_json::json!(root));
                }
                let event = Event::new(
                    format!("e{i}"),
                    "Agent-Morphz".into(),
                    "agent_call".into(),
                    topic.into(),
                    fields,
                );
                assert!(super::forward_console_event(
                    &event,
                    "session-a",
                    &waiting,
                    &tx
                ));
            }
            drop(tx);
            let reply = wait_for_session_reply(&mut rx, "session-a", "input", interval).await;
            assert_eq!(reply.as_deref(), Some("input"));
        }
    }

    #[tokio::test]
    async fn no_reply_ends_cli_wait_even_when_background_tasks_remain() {
        let event = |active_background_tasks| {
            Event::new(
                format!("no-reply-{active_background_tasks}"),
                "Agent-Morphz".to_string(),
                "agent_call".to_string(),
                "chat/no_reply".to_string(),
                serde_json::Map::from_iter([
                    ("session_id".to_string(), serde_json::json!("session-a")),
                    (
                        "active_background_tasks".to_string(),
                        serde_json::json!(active_background_tasks),
                    ),
                ]),
            )
        };

        let terminal = console_message_from_event(&event(0)).unwrap();
        assert_eq!(terminal.2, ConsoleMessageKind::NoReply);
        assert_eq!(
            console_message_from_event(&event(1)).unwrap().2,
            ConsoleMessageKind::NoReply
        );
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        tx.send(super::PendingConsoleMessage {
            target: super::ConsoleTarget::Root(Some("input".to_string())),
            message: terminal,
        })
        .unwrap();
        let reply = wait_for_session_reply(&mut rx, "session-a", "input", None).await;
        assert_eq!(reply.as_deref(), Some(""));
    }

    #[test]
    fn tool_call_activity_renders_names_arguments_and_runtime_decisions() {
        let payload = serde_json::json!({
            "calls": [
                {
                    "id": "read-1",
                    "name": "read",
                    "arguments": "{\n  \"path\": \"src/lib.rs\"\n}",
                    "arguments_chars": 21,
                    "truncated": false
                }
            ],
            "deduplicated_count": 2,
            "rejected_count": 1,
            "rejection_status": "multiple-distinct"
        });
        let rendered = format_tool_call_activity(payload.as_object().unwrap()).unwrap();

        assert!(rendered.contains("[工具调用 1/1] read"));
        assert!(rendered.contains("src/lib.rs"));
        assert!(rendered.contains("已去重 2 个"));
        assert!(rendered.contains("已拒绝 1 个"));
        assert!(rendered.contains("multiple-distinct"));
    }

    #[test]
    fn cli_permission_overrides_remain_orthogonal() {
        let invocation = morphz_command_line_parser()
            .parse([
                "--sandbox=full-access",
                "--approval=human",
                "--network=false",
            ])
            .unwrap();
        let mut config = AppConfig::default();

        apply_cli_config(&invocation, &mut config).unwrap();

        assert_eq!(config.permissions.mode, PermissionMode::Custom);
        assert_eq!(
            config.permissions.sandbox_mode,
            SandboxMode::DangerFullAccess
        );
        assert_eq!(
            config.permissions.approval_policy,
            ApprovalPolicy::OnRequest
        );
        assert_eq!(config.permissions.reviewer, ReviewerKind::User);
        assert!(!config.permissions.network);
    }

    #[test]
    fn cli_theme_override_uses_the_same_strict_theme_names() {
        let invocation = morphz_command_line_parser()
            .parse(["--theme=cyan"])
            .unwrap();
        let mut config = AppConfig::default();
        apply_cli_config(&invocation, &mut config).unwrap();
        assert_eq!(config.tui.theme, TuiTheme::Cyan);

        let invalid = morphz_command_line_parser().parse(["--theme=ultraviolet"]);
        assert!(invalid.is_err());
    }

    #[test]
    fn cli_language_override_is_persisted_in_runtime_config() {
        let invocation = morphz_command_line_parser()
            .parse(["--language=zh-CN"])
            .unwrap();
        let mut config = AppConfig::default();
        apply_cli_config(&invocation, &mut config).unwrap();
        assert_eq!(config.ui.language, UiLanguage::SimplifiedChinese);
    }

    #[test]
    fn configured_language_is_available_before_clap_renders_help() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("config.toml");
        std::fs::write(&path, "[ui]\nlanguage = 'zh-CN'\n").unwrap();
        let args = vec![
            std::ffi::OsString::from("--config-file"),
            path.into_os_string(),
            std::ffi::OsString::from("--help"),
        ];
        assert_eq!(
            bootstrap_config_language(&args),
            Some(UiLanguage::SimplifiedChinese)
        );
    }

    #[test]
    fn cli_reasoning_effort_requires_an_explicit_level() {
        let high = morphz_command_line_parser()
            .parse(["--reasoning-effort=high"])
            .unwrap();
        let mut config = AppConfig::default();
        apply_cli_config(&high, &mut config).unwrap();
        assert_eq!(config.llm.reasoning_effort, Some(ReasoningEffort::High));

        let off = morphz_command_line_parser()
            .parse(["--reasoning-effort=none"])
            .unwrap();
        apply_cli_config(&off, &mut config).unwrap();
        assert_eq!(config.llm.reasoning_effort, Some(ReasoningEffort::Off));

        let max = morphz_command_line_parser()
            .parse(["--reasoning-effort=max"])
            .unwrap();
        apply_cli_config(&max, &mut config).unwrap();
        assert_eq!(config.llm.reasoning_effort, Some(ReasoningEffort::Max));

        for rejected in ["default", "auto", "ultra"] {
            let parsed =
                morphz_command_line_parser().parse([format!("--reasoning-effort={rejected}")]);
            assert!(parsed.is_err(), "expected {rejected} to be rejected");
        }
    }

    #[test]
    fn terminal_approval_requires_an_explicit_answer() {
        assert!(matches!(parse_terminal_approval_input("\n"), Ok(None)));
        assert!(matches!(
            parse_terminal_approval_input("yes"),
            Ok(Some(TerminalApprovalChoice::Once))
        ));
        assert!(matches!(
            parse_terminal_approval_input("no"),
            Ok(Some(TerminalApprovalChoice::Deny))
        ));
        assert_eq!(
            parse_terminal_approval_input("thread"),
            Ok(Some(TerminalApprovalChoice::Thread))
        );
        assert_eq!(
            parse_terminal_approval_input("objective"),
            Ok(Some(TerminalApprovalChoice::Objective))
        );
        assert_eq!(
            parse_terminal_approval_input("session"),
            Ok(Some(TerminalApprovalChoice::Session))
        );
        assert!(parse_terminal_approval_input("maybe").is_err());
    }

    #[test]
    fn serve_help_describes_binding_dashboard_and_non_loopback_authentication() {
        let error = morphz_command_line_parser()
            .parse(["serve", "--help"])
            .unwrap_err();
        let help = error.to_string();
        assert!(help.contains("Usage: morphz serve"));
        assert!(help.contains("--bind <ADDR>"));
        assert!(help.contains("MORPHZ_DASHBOARD_TOKEN"));
        assert!(help.contains("0.0.0.0:18804"));
        assert!(!help.contains("Manage Sessions"));
    }

    #[test]
    fn dashboard_command_uses_ephemeral_random_token_and_loopback_browser_url() {
        let first = generate_dashboard_token().unwrap();
        let second = generate_dashboard_token().unwrap();
        assert_eq!(first.len(), 64);
        assert!(first.bytes().all(|byte| byte.is_ascii_hexdigit()));
        assert_ne!(first, second);
        assert_eq!(
            dashboard_browser_url("0.0.0.0:18804", &first).unwrap(),
            format!("http://127.0.0.1:18804/#token={first}")
        );
        assert_eq!(
            dashboard_browser_url("[::]:9090", &first).unwrap(),
            format!("http://[::1]:9090/#token={first}")
        );
        assert_eq!(
            dashboard_setup_browser_url("0.0.0.0:18804", &first).unwrap(),
            format!("http://127.0.0.1:18804/providers/setup#token={first}")
        );

        let error = morphz_command_line_parser()
            .parse(["dashboard", "--help"])
            .unwrap_err();
        let help = error.to_string();
        assert!(help.contains("cryptographically random temporary authentication token"));
        assert!(help.contains("morphz dashboard --bind=0.0.0.0:18804"));

        let setup_help = morphz_command_line_parser()
            .parse(["setup", "--help"])
            .unwrap_err()
            .to_string();
        assert!(setup_help.contains("Start the embedded Dashboard directly"));
        assert!(setup_help.contains("morphz setup --tui"));
        assert!(setup_help.contains("--bind <ADDR>"));
        assert!(setup_help.contains("--no-open"));
    }

    #[test]
    fn tool_profiles_follow_launcher_role_and_preserve_explicit_choices() {
        use super::apply_command_tools;
        use morphz::config::{ToolConfig, ToolProfile};
        use morphz::runtime::RuntimeToolPolicy;

        let parser = morphz_command_line_parser();
        let cli = parser.parse(["hello"]).unwrap();
        let service = parser.parse(["serve"]).unwrap();
        let normal = RuntimeToolPolicy {
            context_only: false,
            coding_eval: false,
        };
        let evaluation = RuntimeToolPolicy {
            coding_eval: true,
            ..normal
        };
        let mut tools = ToolConfig::default();
        apply_command_tools(&mut tools, &cli, false, &normal);
        assert_eq!(tools.profile, Some(ToolProfile::Mini));
        assert!(tools.include.is_empty());
        let mut tools = ToolConfig::default();
        apply_command_tools(&mut tools, &service, false, &normal);
        assert_eq!(tools.profile, Some(ToolProfile::Core));
        let mut tools = ToolConfig::default();
        apply_command_tools(&mut tools, &service, true, &normal);
        assert_eq!(tools.profile, None);
        apply_command_tools(&mut tools, &cli, false, &evaluation);
        assert_eq!(tools.profile, Some(ToolProfile::Mini));
        assert_eq!(tools.include, ["delegate".to_string()].into());
        for config in [
            "profile='mini'",
            "exclude=['concurrency']",
            "exclude=['delegate']",
        ] {
            let mut tools: ToolConfig = toml::from_str(config).unwrap();
            apply_command_tools(&mut tools, &cli, false, &evaluation);
            assert_eq!(tools.profile, Some(ToolProfile::Mini));
            assert!(tools.include.is_empty());
        }
    }

    #[test]
    fn only_evaluation_commands_require_an_llm_client() {
        let parser = morphz_command_line_parser();
        assert!(command_needs_llm(&parser.parse(["hello"]).unwrap()));
        assert!(command_needs_llm(
            &parser.parse(["session", "resume", "s1"]).unwrap()
        ));
        assert!(command_needs_llm(&parser.parse(["resume"]).unwrap()));
        assert!(command_needs_llm(&parser.parse(["dashboard"]).unwrap()));
        assert!(command_needs_llm(&parser.parse(["setup"]).unwrap()));
        assert!(!command_needs_llm(
            &parser.parse(["session", "list"]).unwrap()
        ));
        assert!(!command_needs_llm(
            &parser.parse(["agent", "create", "--id=a1"]).unwrap()
        ));
    }

    #[test]
    fn dashboard_setup_can_boot_without_a_complete_model_configuration() {
        let parser = morphz_command_line_parser();
        let setup = parser.parse(["setup"]).unwrap();
        let empty = AppConfig::default();
        assert!(build_client(&setup, &empty, true).is_ok());

        let mut partial = AppConfig::default();
        partial.provider_instances.insert(
            "unfinished-service".to_string(),
            morphz::config::ProviderInstanceConfig::default(),
        );
        assert!(build_client(&setup, &partial, true).is_ok());
    }

    #[test]
    fn coordination_mesh_cli_enables_the_experiment_and_defaults_local_identity() {
        let parser = morphz_command_line_parser();
        let invocation = parser
            .parse(["serve", "--coordination-mesh=file:/etc/morphz/mesh.toml"])
            .unwrap();
        let mut config = AppConfig::default();
        apply_cli_config(&invocation, &mut config).unwrap();
        assert!(config
            .experimental
            .enabled
            .contains(morphz::experimental::COGNITIVE_COORDINATION));
        assert_eq!(
            config.experimental.cognitive_coordination.mesh.as_deref(),
            Some("file:/etc/morphz/mesh.toml")
        );
        let participant = config
            .experimental
            .cognitive_coordination
            .participant
            .as_ref()
            .unwrap();
        assert_eq!(participant.agent_id, "default-agent");
        assert_eq!(participant.context_id, "context-default");
        assert!(participant.session_id.is_empty());
    }

    #[tokio::test]
    async fn cli_preserves_an_existing_agents_root_without_switching_context() {
        let workspace = tempfile::tempdir().unwrap();
        let mut config = AppConfig::default();
        config.permissions.workspace_root = workspace.path().to_string_lossy().into_owned();
        let database_path = workspace.path().join("morphz.db");
        let persisted_context_id = "session_1782276906";

        let seed_runtime =
            MorphzRuntime::builder(config.clone(), Arc::new(OfflineClient) as Arc<dyn Client>)
                .database_path(database_path.to_string_lossy())
                .identity(RuntimeIdentity {
                    agent_id: "default-agent".to_string(),
                    context_id: persisted_context_id.to_string(),
                    principal_id: "principal-test".to_string(),
                })
                .build()
                .await
                .unwrap();
        seed_runtime
            .ensure_agent(NewAgent {
                id: "default-agent".to_string(),
                title: "默认 Agent".to_string(),
                root_context_id: persisted_context_id.to_string(),
            })
            .await
            .unwrap();
        seed_runtime
            .ensure_context(NewCognitiveContext {
                id: persisted_context_id.to_string(),
                agent_id: "default-agent".to_string(),
                title: "既有 Root Context".to_string(),
            })
            .await
            .unwrap();
        seed_runtime
            .ensure_session(NewSession {
                id: "session-visible".to_string(),
                agent_id: "default-agent".to_string(),
                context_id: persisted_context_id.to_string(),
                parent_session_id: None,
                title: "Visible Session".to_string(),
                mount_kind: SessionMountKind::ExistingContext,
            })
            .await
            .unwrap();
        drop(seed_runtime);

        let runtime = MorphzRuntime::builder(config, Arc::new(OfflineClient) as Arc<dyn Client>)
            .database_path(database_path.to_string_lossy())
            .identity(RuntimeIdentity {
                agent_id: "default-agent".to_string(),
                context_id: "context-default".to_string(),
                principal_id: "principal-test".to_string(),
            })
            .build()
            .await
            .unwrap();

        assert_eq!(runtime.identity().context_id, "context-default");
        ensure_cli_identity_records(
            &runtime,
            &runtime.identity().agent_id,
            &runtime.identity().context_id,
        )
        .await
        .unwrap();
        assert_eq!(
            runtime
                .get_agent("default-agent")
                .await
                .unwrap()
                .unwrap()
                .root_context_id,
            persisted_context_id
        );
        assert!(runtime
            .get_context("context-default")
            .await
            .unwrap()
            .is_some());
        let sessions = runtime.list_sessions(false).await.unwrap();
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0].id, "session-visible");
    }

    #[tokio::test]
    async fn new_sessions_share_context_while_independent_sessions_copy_the_mind() {
        let workspace = tempfile::tempdir().unwrap();
        let mut config = AppConfig::default();
        config.permissions.workspace_root = workspace.path().to_string_lossy().into_owned();
        let database_path = workspace.path().join("morphz.db");
        let runtime = MorphzRuntime::builder(config, Arc::new(OfflineClient) as Arc<dyn Client>)
            .database_path(database_path.to_string_lossy())
            .identity(RuntimeIdentity::default())
            .build()
            .await
            .unwrap();
        runtime.start().await.unwrap();
        let parser = morphz_command_line_parser();

        let first = select_or_create_console_session(
            &runtime,
            &parser.parse(std::iter::empty::<&str>()).unwrap(),
            "default-agent",
            "context-default",
        )
        .await
        .unwrap();
        let first_record = first.record().await.unwrap().unwrap();
        assert_eq!(first_record.context_id, "context-default");

        let (latest, prompt) =
            resolve_resumed_session(&runtime, &parser.parse(["resume"]).unwrap())
                .await
                .unwrap();
        assert_eq!(latest.id(), first.id());
        assert!(prompt.is_empty());

        let (explicit_resume, prompt) = resolve_resumed_session(
            &runtime,
            &parser
                .parse(["resume", first.id(), "继续当前任务"])
                .unwrap(),
        )
        .await
        .unwrap();
        assert_eq!(explicit_resume.id(), first.id());
        assert_eq!(prompt, "继续当前任务");

        let explicit = parser.parse([format!("--session={}", first.id())]).unwrap();
        let resumed = select_or_create_console_session(
            &runtime,
            &explicit,
            "default-agent",
            "context-default",
        )
        .await
        .unwrap();
        assert_eq!(resumed.id(), first.id());
        let conflicting = parser
            .parse([
                format!("--session={}", first.id()),
                "--context=another-context".to_string(),
            ])
            .unwrap();
        let error = select_or_create_console_session(
            &runtime,
            &conflicting,
            "default-agent",
            "context-default",
        )
        .await
        .err()
        .expect("conflicting mount selectors must be rejected");
        assert!(error.to_string().contains("与 --context 不一致"));

        let independent = parser
            .parse([
                "session",
                "create",
                "--independent",
                "--id=independent-test",
            ])
            .unwrap();
        create_session_command(&runtime, &independent, "default-agent", "context-default")
            .await
            .unwrap();
        let independent_record = runtime
            .get_session("independent-test")
            .await
            .unwrap()
            .unwrap();
        assert_ne!(independent_record.context_id, "context-default");
        let copied_context = runtime
            .get_context(&independent_record.context_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            copied_context.seed_context_id.as_deref(),
            Some("context-default")
        );
        assert_eq!(
            copied_context.seed_projection.as_deref(),
            Some("mind_snapshot")
        );
    }

    #[test]
    fn first_run_oauth_setup_and_nested_stderr_guard_preserve_state() {
        let parser = morphz_command_line_parser();
        let root = parser.parse([] as [&str; 0]).unwrap();
        let empty = AppConfig::default();
        assert!(super::build_client_for_mode(&root, &empty, true, false).is_err());
        assert!(super::build_client_for_mode(&root, &empty, true, true).is_ok());

        let prev = super::STDERR_LOGS_SILENCED.swap(true, std::sync::atomic::Ordering::SeqCst);
        {
            let _guard = super::SilenceStderrLogsGuard::activate();
            assert!(super::STDERR_LOGS_SILENCED.load(std::sync::atomic::Ordering::SeqCst));
        }
        assert!(
            super::STDERR_LOGS_SILENCED.load(std::sync::atomic::Ordering::SeqCst),
            "nested guard drop must restore prior silenced state"
        );
        super::STDERR_LOGS_SILENCED.store(prev, std::sync::atomic::Ordering::SeqCst);
    }

    #[test]
    fn round4_plain_bypass_and_canonical_doctor_config() {
        let parser = morphz_command_line_parser();
        let plain = parser.parse(["--plain"]).unwrap();
        let mut config = AppConfig::default();
        assert!(!super::should_run_first_time_setup_with_terminal(
            &plain, &config, true
        ));

        // Canonical setup output omits legacy `llm.provider` and uses [services]/[accounts]/[models].
        config.provider_instances.insert(
            "openai".to_string(),
            morphz::config::ProviderInstanceConfig {
                protocol: morphz::config::ModelProtocol::OpenaiResponses,
                base_url: "https://api.openai.com/v1".to_string(),
                accounts: vec!["openai-default".to_string()],
                ..Default::default()
            },
        );
        config.auth_accounts.insert(
            "openai-default".to_string(),
            morphz::config::AuthAccountConfig {
                auth_adapter: "none".to_string(),
                provider: Some("openai".to_string()),
                ..Default::default()
            },
        );
        config.model_routes.insert(
            "gpt-5".to_string(),
            morphz::config::ModelRouteConfig {
                display_alias: None,
                aliases: Vec::new(),
                candidates: vec![morphz::config::ModelRouteCandidateConfig {
                    provider: "openai".to_string(),
                    model: "gpt-5".to_string(),
                    priority: 0,
                    account: Some("openai-default".to_string()),
                    capabilities: Vec::new(),
                }],
                affinity: morphz::config::ModelRouteAffinity::Context,
                selection: morphz::config::ModelRouteSelection::AvailableLeastRecentlyUsed,
                fallback: false,
            },
        );
        config.llm.model = "gpt-5".to_string();
        let (status, summary) = super::doctor_provider_summary(&config);
        assert_eq!(status, "ok", "canonical config failed doctor: {summary}");
        assert!(summary.contains("openai"));
    }

    #[test]
    fn round5_job_pagination_diagnostics_client_route_aliases_and_oauth_stdin_drop() {
        let parser = morphz_command_line_parser();
        assert!(parser
            .parse(["job", "--cursor", "c1", "--limit", "10"])
            .is_ok());
        assert!(parser
            .parse(["job", "list", "--cursor", "c2", "--limit", "25"])
            .is_ok());

        for args in [
            vec!["provider", "test"],
            vec!["provider", "account", "test", "openai-default"],
            vec!["model", "route", "test", "gpt-5"],
            vec!["model", "refresh"],
        ] {
            let inv = parser.parse(args).unwrap();
            assert!(!command_needs_llm(&inv));
            assert!(super::command_needs_diagnostics_client(&inv));
        }

        let mut config = AppConfig::default();
        config.provider_instances.insert(
            "openai".to_string(),
            morphz::config::ProviderInstanceConfig {
                protocol: morphz::config::ModelProtocol::OpenaiResponses,
                base_url: "https://api.openai.com/v1".to_string(),
                accounts: vec!["openai-default".to_string()],
                ..Default::default()
            },
        );
        config.auth_accounts.insert(
            "openai-default".to_string(),
            morphz::config::AuthAccountConfig {
                auth_adapter: "none".to_string(),
                provider: Some("openai".to_string()),
                ..Default::default()
            },
        );
        config.model_routes.insert(
            "gpt-5".to_string(),
            morphz::config::ModelRouteConfig {
                display_alias: None,
                aliases: vec!["fast-default".to_string()],
                candidates: vec![morphz::config::ModelRouteCandidateConfig {
                    provider: "openai".to_string(),
                    model: "gpt-5".to_string(),
                    priority: 0,
                    account: Some("openai-default".to_string()),
                    capabilities: Vec::new(),
                }],
                affinity: morphz::config::ModelRouteAffinity::Context,
                selection: morphz::config::ModelRouteSelection::AvailableLeastRecentlyUsed,
                fallback: false,
            },
        );
        config.llm.provider = Some("openai".to_string());
        config.llm.model = "fast-default".to_string();
        let (status, summary) = super::doctor_provider_summary(&config);
        assert_eq!(status, "ok", "doctor failed on route alias: {summary}");
        config.llm.provider = None;
        let test_inv = parser.parse(["provider", "test"]).unwrap();
        assert_eq!(
            super::selected_provider_id(&config, &test_inv).unwrap(),
            "openai"
        );

        let reader = super::OAuthStdinReader::spawn();
        drop(reader);
    }

    #[tokio::test]
    async fn round6_cli_options_doctor_credentials_legacy_probe_and_oauth_pipe_reader() {
        let parser = morphz_command_line_parser();
        let route_test = parser
            .parse(["model", "route", "test", "gpt-5", "--account", "acct-2"])
            .unwrap();
        assert_eq!(super::option_value(&route_test, "account"), Some("acct-2"));

        let acct_test = parser
            .parse(["provider", "account", "test", "acct-2", "--route", "fast"])
            .unwrap();
        assert_eq!(super::option_value(&acct_test, "route"), Some("fast"));

        let complete_poll = parser
            .parse(["provider", "account", "complete", "login-1", "--poll"])
            .unwrap();
        assert!(super::switch_enabled(&complete_poll, "poll").unwrap());

        let complete_code = parser
            .parse([
                "provider", "account", "complete", "login-1", "--code", "c123", "--state", "s456",
            ])
            .unwrap();
        assert_eq!(super::option_value(&complete_code, "code"), Some("c123"));
        assert_eq!(super::option_value(&complete_code, "state"), Some("s456"));

        // `doctor_provider_summary` must report error when referenced credential is missing/unset.
        let mut missing_cred = AppConfig::default();
        missing_cred.provider_instances.insert(
            "openai".to_string(),
            morphz::config::ProviderInstanceConfig {
                protocol: morphz::config::ModelProtocol::OpenaiResponses,
                base_url: "https://api.openai.com/v1".to_string(),
                accounts: vec!["openai-default".to_string()],
                ..Default::default()
            },
        );
        missing_cred.auth_accounts.insert(
            "openai-default".to_string(),
            morphz::config::AuthAccountConfig {
                auth_adapter: "credential".to_string(),
                credential_ref: "missing_key".to_string(),
                provider: Some("openai".to_string()),
                ..Default::default()
            },
        );
        missing_cred.model_routes.insert(
            "gpt-5".to_string(),
            morphz::config::ModelRouteConfig {
                candidates: vec![morphz::config::ModelRouteCandidateConfig {
                    provider: "openai".to_string(),
                    model: "gpt-5".to_string(),
                    priority: 0,
                    account: Some("openai-default".to_string()),
                    capabilities: Vec::new(),
                }],
                ..Default::default()
            },
        );
        missing_cred.llm.model = "gpt-5".to_string();
        let (doc_status, doc_summary) = super::doctor_provider_summary(&missing_cred);
        assert_eq!(
            doc_status, "error",
            "expected doctor error, got {doc_summary}"
        );

        // Legacy `morphz provider test anthropic --model m` must not fail client startup without llm.provider.
        let mut legacy = AppConfig::default();
        legacy.providers.insert(
            "anthropic".to_string(),
            morphz::config::ProviderConfig {
                protocol: morphz::config::ModelProtocol::AnthropicMessages,
                base_url: "https://api.anthropic.com".to_string(),
                ..Default::default()
            },
        );
        let probe_inv = parser
            .parse([
                "provider",
                "test",
                "anthropic",
                "--model",
                "claude-sonnet-4-5",
            ])
            .unwrap();
        assert!(super::build_client_for_mode(&probe_inv, &legacy, false, false).is_ok());

        // `OAuthStdinReader` must handle multi-line buffered input cleanly and drop cleanly on partial bytes.
        #[cfg(unix)]
        {
            use std::io::Write;
            let (read_fd, write_fd) = nix::unistd::pipe().unwrap();
            let mut writer = std::fs::File::from(write_fd);
            let mut reader = super::OAuthStdinReader::spawn_from_fd(read_fd);
            writer
                .write_all(b"first\nsecond\nhalf-without-newline")
                .unwrap();
            writer.flush().unwrap();
            assert_eq!(reader.next_line().await.unwrap().as_deref(), Some("first"));
            assert_eq!(reader.next_line().await.unwrap().as_deref(), Some("second"));
            // Keep `writer` alive across drop(reader) to prove half-line input does not deadlock Drop!
            let (done_tx, done_rx) = std::sync::mpsc::channel();
            std::thread::spawn(move || {
                drop(reader);
                let _ = done_tx.send(());
            });
            assert!(
                done_rx
                    .recv_timeout(std::time::Duration::from_secs(2))
                    .is_ok(),
                "OAuthStdinReader::drop deadlocked on unterminated stdin bytes"
            );
            drop(writer);
        }
    }

    #[tokio::test]
    async fn round7_cli_recall_options_runtime_doctor_provider_test_and_objective_monitor() {
        // 1) Missing `context recall search` / `context recall frame` options parse cleanly.
        let parser = morphz_command_line_parser();
        let recall_search = parser
            .parse([
                "context",
                "recall",
                "search",
                "sandbox",
                "--since",
                "2026-08-04T00:00:00+08:00",
                "--until",
                "2026-08-05T00:00:00+08:00",
            ])
            .unwrap();
        assert_eq!(
            super::option_value(&recall_search, "since"),
            Some("2026-08-04T00:00:00+08:00")
        );
        assert_eq!(
            super::option_value(&recall_search, "until"),
            Some("2026-08-05T00:00:00+08:00")
        );

        let recall_frame = parser
            .parse([
                "context",
                "recall",
                "frame",
                "frame-1",
                "--depth",
                "2",
                "--direction",
                "ancestors",
                "--max-nodes",
                "16",
                "--include-events",
                "--no-bodies",
            ])
            .unwrap();
        assert_eq!(super::option_value(&recall_frame, "depth"), Some("2"));
        assert_eq!(
            super::option_value(&recall_frame, "direction"),
            Some("ancestors")
        );
        assert_eq!(super::option_value(&recall_frame, "max-nodes"), Some("16"));
        assert!(super::switch_enabled(&recall_frame, "include-events").unwrap());
        assert!(super::switch_enabled(&recall_frame, "no-bodies").unwrap());

        // 2) `doctor_provider_summary_for_runtime` resolves SecretStore-managed credentials and
        // respects durable `provider_account_states` (`Disabled` / failover to enabled secondary).
        let workspace = tempfile::tempdir().unwrap();
        let secret_alias = "MORPHZ_ROUND7_DOCTOR_MANAGED_KEY";
        let secret_store = Arc::new(
            morphz::secret_store::SecretStore::new(
                workspace.path().join("secrets.json"),
                Arc::new(morphz::secret_store::HostEnvFileSecretBackend::new(
                    workspace.path().join("secrets.env"),
                )),
            )
            .unwrap(),
        );
        secret_store
            .put(
                secret_alias,
                "sk-round7-secret",
                morphz::secret_store::SecretScopeKind::Runtime,
                None,
            )
            .unwrap();

        let mut config = AppConfig::default();
        config.permissions.workspace_root = workspace.path().to_string_lossy().into_owned();
        config.provider_instances.insert(
            "openai".to_string(),
            morphz::config::ProviderInstanceConfig {
                protocol: morphz::config::ModelProtocol::OpenaiResponses,
                base_url: "https://api.openai.com/v1".to_string(),
                accounts: vec!["acct-primary".to_string(), "acct-backup".to_string()],
                ..Default::default()
            },
        );
        config.credentials.insert(
            "managed_static".to_string(),
            morphz::config::CredentialConfig {
                source: morphz::config::CredentialSource::Env,
                name: Some(secret_alias.to_string()),
                ..Default::default()
            },
        );
        for account_id in ["acct-primary", "acct-backup"] {
            config.auth_accounts.insert(
                account_id.to_string(),
                morphz::config::AuthAccountConfig {
                    auth_adapter: "credential".to_string(),
                    credential_ref: "managed_static".to_string(),
                    provider: Some("openai".to_string()),
                    ..Default::default()
                },
            );
        }
        config.model_routes.insert(
            "gpt-5".to_string(),
            morphz::config::ModelRouteConfig {
                candidates: vec![morphz::config::ModelRouteCandidateConfig {
                    provider: "openai".to_string(),
                    model: "gpt-5".to_string(),
                    priority: 0,
                    account: None,
                    capabilities: Vec::new(),
                }],
                ..Default::default()
            },
        );
        config.llm.model = "gpt-5".to_string();

        // Process-env-only check would fail without SecretStore; runtime doctor must succeed.
        assert_eq!(super::doctor_provider_summary(&config).0, "error");
        let db_path = workspace.path().join("doctor-runtime.sqlite");
        let runtime =
            MorphzRuntime::builder(config.clone(), Arc::new(OfflineClient) as Arc<dyn Client>)
                .database_path(db_path.to_string_lossy())
                .secret_store(Arc::clone(&secret_store))
                .build()
                .await
                .unwrap();
        let (status, summary) = super::doctor_provider_summary_for_runtime(&runtime, &config).await;
        assert_eq!(
            status, "ok",
            "runtime doctor failed with SecretStore: {summary}"
        );

        // Disable primary account in DB -> still `ok` via backup account; disable both -> `error`.
        runtime
            .control_provider_account(
                "acct-primary",
                None,
                morphz::provider::control::ProviderAccountControlAction::Disable,
            )
            .await
            .unwrap();
        let (fallback_status, fallback_summary) =
            super::doctor_provider_summary_for_runtime(&runtime, &config).await;
        assert_eq!(
            fallback_status, "ok",
            "expected backup account to pass doctor: {fallback_summary}"
        );
        runtime
            .control_provider_account(
                "acct-backup",
                None,
                morphz::provider::control::ProviderAccountControlAction::Disable,
            )
            .await
            .unwrap();
        let (disabled_status, _) =
            super::doctor_provider_summary_for_runtime(&runtime, &config).await;
        assert_eq!(disabled_status, "error");

        // 3) `select_provider_test_target` picks healthy enabled/authenticated account over `accounts.first()`.
        runtime
            .control_provider_account(
                "acct-backup",
                None,
                morphz::provider::control::ProviderAccountControlAction::Enable,
            )
            .await
            .unwrap();
        let mut snapshot = runtime.provider_control_snapshot().await.unwrap();
        if let Some(second) = snapshot.auth_accounts.get_mut("acct-backup") {
            second.oauth = true;
            second.authenticated = true;
        }
        let (selected_route, pinned_account) =
            super::select_provider_test_target(&snapshot, "openai", "gpt-5").unwrap();
        assert_eq!(selected_route, "gpt-5");
        assert_eq!(pinned_account.as_deref(), Some("acct-backup"));

        // 4) `ObjectiveMonitorDeliveryState` keeps short commit-race deliveries while resetting
        // stale intermediate multi-turn deliveries once the race window expires.
        let grace = std::time::Duration::from_secs(2);
        let t0 = std::time::Instant::now();
        let mut monitor = super::ObjectiveMonitorDeliveryState::default();
        monitor.record_terminal_delivery(t0); // intermediate turn Final/NoReply while Active
        assert!(!monitor.evaluate(false, t0 + std::time::Duration::from_millis(300), grace));
        // Final turn transitions to stopped without a new delivery yet -> wait grace.
        assert!(!monitor.evaluate(true, t0 + std::time::Duration::from_millis(350), grace));
        assert!(monitor.evaluate(
            true,
            t0 + grace + std::time::Duration::from_millis(350),
            grace
        ));
        // Final arriving milliseconds before DB commit survives the commit-race window and exits immediately.
        let mut race_monitor = super::ObjectiveMonitorDeliveryState::default();
        race_monitor.record_terminal_delivery(t0);
        // Delivery right as objective reaches stopped survives short window.
        assert!(!race_monitor.evaluate(false, t0 + std::time::Duration::from_millis(5), grace));
        assert!(race_monitor.evaluate(true, t0 + std::time::Duration::from_millis(20), grace));
    }

    #[tokio::test]
    async fn round8_parent_subcommand_guards_doctor_oauth_revoked_and_provider_account_routing() {
        // 1) Pure group parent commands require a subcommand at parse time, while list-defaulting parents work.
        let parser = morphz_command_line_parser();
        for missing_subcmd in [
            vec!["context", "recall"],
            vec!["scheduler", "thread"],
            vec!["trajectory"],
            vec!["storage"],
        ] {
            assert!(
                parser.parse(missing_subcmd.clone()).is_err(),
                "expected subcommand_required error for {missing_subcmd:?}"
            );
        }
        for defaulted_parent in [
            vec!["model"],
            vec!["profile"],
            vec!["harness"],
            vec!["objective"],
        ] {
            assert!(
                parser.parse(defaulted_parent.clone()).is_ok(),
                "expected default list subcommand parse ok for {defaulted_parent:?}"
            );
        }

        // 2) `doctor_provider_summary_for_runtime` rejects Revoked/Invalid primary and falls back to healthy backup.
        let workspace = tempfile::tempdir().unwrap();
        let secret_alias = "MORPHZ_ROUND8_RUNTIME_KEY";
        let secret_store = Arc::new(
            morphz::secret_store::SecretStore::new(
                workspace.path().join("secrets.json"),
                Arc::new(morphz::secret_store::HostEnvFileSecretBackend::new(
                    workspace.path().join("secrets.env"),
                )),
            )
            .unwrap(),
        );
        secret_store
            .put(
                secret_alias,
                "sk-round8-secret",
                morphz::secret_store::SecretScopeKind::Runtime,
                None,
            )
            .unwrap();

        let mut config = AppConfig::default();
        config.permissions.workspace_root = workspace.path().to_string_lossy().into_owned();
        config.provider_instances.insert(
            "openai".to_string(),
            morphz::config::ProviderInstanceConfig {
                protocol: morphz::config::ModelProtocol::OpenaiResponses,
                base_url: "https://api.openai.com/v1".to_string(),
                accounts: vec!["acct-oauth".to_string(), "acct-static".to_string()],
                ..Default::default()
            },
        );
        config.credentials.insert(
            "static_cred".to_string(),
            morphz::config::CredentialConfig {
                source: morphz::config::CredentialSource::Env,
                name: Some(secret_alias.to_string()),
                ..Default::default()
            },
        );
        config.auth_accounts.insert(
            "acct-oauth".to_string(),
            morphz::config::AuthAccountConfig {
                auth_adapter: "openai-oauth".to_string(),
                credential_ref: "acct-oauth-token".to_string(),
                provider: Some("openai".to_string()),
                ..Default::default()
            },
        );
        config.auth_accounts.insert(
            "acct-static".to_string(),
            morphz::config::AuthAccountConfig {
                auth_adapter: "credential".to_string(),
                credential_ref: "static_cred".to_string(),
                provider: Some("openai".to_string()),
                ..Default::default()
            },
        );
        config.model_routes.insert(
            "gpt-5".to_string(),
            morphz::config::ModelRouteConfig {
                candidates: vec![morphz::config::ModelRouteCandidateConfig {
                    provider: "openai".to_string(),
                    model: "gpt-5".to_string(),
                    priority: 0,
                    account: None,
                    capabilities: Vec::new(),
                }],
                ..Default::default()
            },
        );
        config.llm.model = "gpt-5".to_string();

        let db_path = workspace.path().join("round8-doctor.sqlite");
        let runtime =
            MorphzRuntime::builder(config.clone(), Arc::new(OfflineClient) as Arc<dyn Client>)
                .database_path(db_path.to_string_lossy())
                .secret_store(Arc::clone(&secret_store))
                .build()
                .await
                .unwrap();
        // `acct-oauth` has no token, so `validate_primary_provider` should fail over to `acct-static`.
        let (ok_status, ok_summary) =
            super::doctor_provider_summary_for_runtime(&runtime, &config).await;
        assert_eq!(
            ok_status, "ok",
            "expected failover to acct-static, got {ok_summary}"
        );

        // Disable `acct-static`: now only unauthenticated `acct-oauth` remains -> error!
        runtime
            .control_provider_account(
                "acct-static",
                None,
                morphz::provider::control::ProviderAccountControlAction::Disable,
            )
            .await
            .unwrap();
        let (err_status, _) = super::doctor_provider_summary_for_runtime(&runtime, &config).await;
        assert_eq!(err_status, "error");

        // 3) `select_provider_test_target` prefers healthier cross-route candidate & skips Invalid/Revoked;
        // `select_provider_account_test_route` ignores candidates pinned to a different account.
        let mut snapshot = runtime.provider_control_snapshot().await.unwrap();
        snapshot.model_routes.clear();
        snapshot.model_routes.insert(
            "a-broken".to_string(),
            morphz::config::ModelRouteConfig {
                candidates: vec![morphz::config::ModelRouteCandidateConfig {
                    provider: "openai".to_string(),
                    model: "gpt-5".to_string(),
                    priority: 0,
                    account: Some("acct-oauth".to_string()),
                    capabilities: Vec::new(),
                }],
                ..Default::default()
            },
        );
        snapshot.model_routes.insert(
            "z-healthy".to_string(),
            morphz::config::ModelRouteConfig {
                candidates: vec![morphz::config::ModelRouteCandidateConfig {
                    provider: "openai".to_string(),
                    model: "gpt-5".to_string(),
                    priority: 5,
                    account: Some("acct-static".to_string()),
                    capabilities: Vec::new(),
                }],
                ..Default::default()
            },
        );
        if let Some(acc) = snapshot.auth_accounts.get_mut("acct-static") {
            acc.effective_enabled = true;
            acc.state = None;
        }
        let (best_route, best_acc) =
            super::select_provider_test_target(&snapshot, "openai", "").unwrap();
        assert_eq!(best_route, "z-healthy");
        assert_eq!(best_acc.as_deref(), Some("acct-static"));

        assert_eq!(
            super::select_provider_account_test_route(&snapshot, "acct-static").as_deref(),
            Some("z-healthy")
        );
    }
}
