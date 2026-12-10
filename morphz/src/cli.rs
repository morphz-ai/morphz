//! Product-level command-line schema powered by Clap.
//!
//! Morphz keeps one intentionally unusual convenience: text entered directly
//! after `morphz` is an Agent prompt. Exact command names still select the
//! structured CLI, and `--` always forces the remaining text to be a prompt.
//! Everything below that boundary follows conventional Clap semantics.

use crate::i18n::Locale;
use clap::{
    builder::{StringValueParser, TypedValueParser},
    error::ErrorKind,
    Arg, ArgAction, ArgMatches, Command, Error as ClapError,
};
use std::collections::BTreeMap;
use std::ffi::OsString;

const VALUE_OPTIONS: &[&str] = &[
    "cwd",
    "add-dir",
    "profile",
    "provider",
    "model",
    "reasoning-effort",
    "agent",
    "context",
    "session",
    "sandbox",
    "approval",
    "config-file",
    "set",
    "log-level",
    "theme",
    "language",
    "format",
    "bind",
    "id",
    "title",
    "limit",
    "cursor",
    "reason",
    "token-budget",
    "harness",
    "network",
    "server-url",
    "token-env",
    "pairing-code",
    "node-name",
    "node-id",
    "credential-file",
    "target-id",
    "target-name",
    "workers",
    "workspace",
    "receipt-file",
    "owner",
    "expected-server-url",
    "status",
    "scope",
    "scope-id",
    "revision",
    "expected-revision",
    "thread-id",
    "context-id",
    "ttl",
    "after",
    "output",
    "max-events",
    "max-bytes",
    "account",
    "route",
    "code",
    "state",
    "objective-id",
    "trajectory-profile",
    "enable-experimental",
    "coordination-mesh",
    "to",
    "update-version",
    "sqlite",
    "postgres-url-env",
    "tool-schema",
    "since",
    "until",
    "depth",
    "direction",
    "max-nodes",
];

const SWITCH_OPTIONS: &[&str] = &[
    "independent",
    "last",
    "include-archived",
    "include-terminal",
    "tui",
    "plain",
    "no-open",
    "include-user-content",
    "allow-training",
    "allow-downgrade",
    "install",
    "acknowledge-write-block",
    "write",
    "check",
    "poll",
    "include-events",
    "no-bodies",
    "lock-workspace",
    "full-access",
    "re-pair",
    "json",
    "force",
    "migrate-url",
    "online",
];

const TOP_LEVEL_COMMANDS: &[&str] = &[
    "exec",
    "resume",
    "serve",
    "dashboard",
    "edge",
    "target",
    "lease",
    "execution",
    "setup",
    "provider",
    "model",
    "profile",
    "context",
    "scheduler",
    "session",
    "agent",
    "harness",
    "objective",
    "trajectory",
    "storage",
    "experiment",
    "job",
    "config",
    "update",
    "doctor",
    "completion",
    "version",
    "help",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedOption {
    occurrences: Vec<Option<String>>,
}

impl ParsedOption {
    pub fn occurrences(&self) -> &[Option<String>] {
        &self.occurrences
    }

    pub fn last_value(&self) -> Option<&str> {
        self.occurrences.last().and_then(|value| value.as_deref())
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Invocation {
    command_path: Vec<String>,
    options: BTreeMap<String, ParsedOption>,
    prompt_args: Vec<String>,
}

impl Invocation {
    pub fn command_path(&self) -> &[String] {
        &self.command_path
    }

    pub fn options(&self) -> &BTreeMap<String, ParsedOption> {
        &self.options
    }

    pub fn option(&self, name: &str) -> Option<&ParsedOption> {
        self.options.get(name)
    }

    pub fn has_option(&self, name: &str) -> bool {
        self.options.contains_key(name)
    }

    pub fn prompt_args(&self) -> &[String] {
        &self.prompt_args
    }

    pub fn prompt(&self) -> String {
        self.prompt_args.join(" ")
    }

    fn from_matches(matches: &ArgMatches) -> Self {
        let mut options = BTreeMap::new();
        for name in VALUE_OPTIONS {
            if let Some(values) = matched_values(matches, name) {
                options.insert(
                    (*name).to_string(),
                    ParsedOption {
                        occurrences: values.into_iter().map(Some).collect(),
                    },
                );
            }
        }
        for name in SWITCH_OPTIONS {
            if matched_switch(matches, name) {
                options.insert(
                    (*name).to_string(),
                    ParsedOption {
                        occurrences: vec![None],
                    },
                );
            }
        }
        Self {
            command_path: command_path(matches),
            options,
            prompt_args: matched_prompt(matches),
        }
    }
}

#[derive(Debug, Clone)]
pub struct CommandLineParser {
    command: Command,
}

impl CommandLineParser {
    pub fn parse_with_matches<I, S>(&self, args: I) -> Result<(Invocation, ArgMatches), ClapError>
    where
        I: IntoIterator<Item = S>,
        S: Into<OsString>,
    {
        let raw = args.into_iter().map(Into::into).collect::<Vec<_>>();
        if raw.first().is_some_and(|value| value == "help") {
            let help_argv = std::iter::once(OsString::from("morphz"))
                .chain(raw.iter().skip(1).cloned())
                .chain(std::iter::once(OsString::from("--help")));
            return match self.command.clone().try_get_matches_from(help_argv) {
                Err(error) => Err(error),
                Ok(_) => unreachable!("--help must terminate Clap parsing"),
            };
        }
        let argv = std::iter::once(OsString::from("morphz")).chain(raw.iter().cloned());
        let matches = self.command.clone().try_get_matches_from(argv)?;
        let invocation = Invocation::from_matches(&matches);

        if invocation.command_path.is_empty() && !raw.iter().any(|value| value == "--") {
            if let Some(typed) = invocation.prompt_args.first() {
                if let Some(suggestion) = nearest_command(typed) {
                    if looks_like_top_level_command_typo(&self.command, suggestion, &raw) {
                        let mut command = self.command.clone();
                        return Err(command.error(
                            ErrorKind::InvalidSubcommand,
                            format!(
                                "unrecognized subcommand '{typed}'\n\n  tip: a similar subcommand exists: '{suggestion}'"
                            ),
                        ));
                    }
                }
            }
        }

        Ok((invocation, matches))
    }

    pub fn parse<I, S>(&self, args: I) -> Result<Invocation, ClapError>
    where
        I: IntoIterator<Item = S>,
        S: Into<OsString>,
    {
        self.parse_with_matches(args)
            .map(|(invocation, _)| invocation)
    }
}

pub fn morphz_command_line_parser() -> CommandLineParser {
    morphz_command_line_parser_for(Locale::English)
}

pub fn morphz_command_line_parser_for(locale: Locale) -> CommandLineParser {
    CommandLineParser {
        command: morphz_command_for(locale),
    }
}

/// Returns the canonical command schema for help, parsing and completions.
pub fn morphz_command() -> Command {
    morphz_command_for(Locale::English)
}

pub fn morphz_command_for(locale: Locale) -> Command {
    let command = Command::new("morphz")
        .version(crate::build_info::VERSION)
        .about(locale.text(
            "S-Expression Cognitive Machine runtime",
            "S 表达式认知机运行时",
        ))
        .long_about(locale.text(
            "Morphz is an S-Expression Cognitive Machine with persistent Context, Sessions, Objectives and a fullscreen terminal UI. The language model is its nondeterministic semantic processor; the Runtime is its deterministic transactional kernel.\n\nText entered without a subcommand is sent directly to the selected Agent instance.",
            "Morphz 是一台具有持久上下文、会话、目标和全屏终端界面的 S 表达式认知机。语言模型是它的非确定性语义处理器，运行时是确定性事务内核。\n\n不带子命令输入的文本会直接发送给所选智能体实例。",
        ))
        .propagate_version(true)
        .next_line_help(true)
        .help_expected(true)
        .args(global_args(locale))
        .arg(prompt_arg("PROMPT", 0, None).help(locale.text(
            "Send text directly to the Agent",
            "直接向智能体发送文本",
        )))
        .subcommands([
            exec_command(locale),
            resume_command("resume", locale),
            serve_command(locale),
            dashboard_command(locale),
            edge_command(locale),
            target_command(locale),
            capability_lease_command(locale),
            execution_command(locale),
            setup_command(locale),
            provider_command(locale),
            model_command(locale),
            profile_command(locale),
            context_command(locale),
            scheduler_command(locale),
            session_command(locale),
            agent_command(locale),
            harness_command(locale),
            objective_command(locale),
            trajectory_command(locale),
            storage_command(locale),
            experiment_command(locale),
            job_command(locale),
            config_command(locale),
            update_command(locale),
            Command::new("doctor")
                .about(locale.text(
                    "Check storage, workspace, permissions and provider setup",
                    "检查存储、工作区、权限和模型服务商配置",
                ))
                .after_help(locale.text("Example:\n  morphz doctor", "示例：\n  morphz doctor")),
            Command::new("completion")
                .about(locale.text(
                    "Generate shell completion definitions",
                    "生成命令行补全定义",
                ))
                .arg(
                    prompt_arg("SHELL", 1, Some(1))
                        .value_parser(["bash", "elvish", "fish", "powershell", "zsh"])
                        .help(locale.text(
                            "Shell to generate completions for",
                            "要生成补全定义的命令行环境",
                        )),
                )
                .after_help(locale.text(
                    "Example:\n  morphz completion zsh > ~/.zfunc/_morphz",
                    "示例：\n  morphz completion zsh > ~/.zfunc/_morphz",
                )),
            Command::new("version")
                .about(locale.text("Print the Morphz version", "显示 Morphz 版本"))
                .after_help(locale.text("Example:\n  morphz version", "示例：\n  morphz version")),
        ])
        .after_help(locale.text(
            "Examples:\n  morphz\n  morphz please help me fix this project\n  morphz -- session list\n  morphz session list --format=json\n  morphz resume --context=context-default",
            "示例：\n  morphz\n  morphz 请帮我修复这个项目\n  morphz -- session list\n  morphz session list --format=json\n  morphz resume --context=context-default",
        ));

    localize_command_chrome(command, locale, true)
}

fn update_command(locale: Locale) -> Command {
    Command::new("update")
        .about(locale.text(
            "Update Morphz from a verified GitHub Release",
            "从经过校验的 GitHub Release 更新 Morphz",
        ))
        .arg(
            Arg::new("update-version")
                .long("to")
                .value_name("VERSION")
                .help(locale.text(
                    "Install an exact released version instead of latest",
                    "安装指定的已发布版本，而不是最新版本",
                )),
        )
        .arg(
            Arg::new("allow-downgrade")
                .long("allow-downgrade")
                .action(ArgAction::SetTrue)
                .help(locale.text(
                    "Allow --to to install an older release",
                    "允许 --to 安装较旧的发行版本",
                )),
        )
        .subcommands([
            Command::new("status").about(locale.text(
                "Check the latest release without changing any files",
                "检查最新发行版本，不修改任何文件",
            )),
            Command::new("rollback").about(locale.text(
                "Restore the version retained by the last update",
                "恢复上次更新保留的旧版本",
            )),
        ])
        .after_help(locale.text(
            "Examples:\n  morphz update status\n  morphz update\n  morphz update --to 0.2.0\n  morphz update rollback",
            "示例：\n  morphz update status\n  morphz update\n  morphz update --to 0.2.0\n  morphz update rollback",
        ))
}

const ZH_HELP_TEMPLATE_FULL: &str = "{before-help}{about-with-newline}\n用法：{usage}\n\n命令：\n{subcommands}\n参数：\n{positionals}\n选项：\n{options}{after-help}";
const ZH_HELP_TEMPLATE_COMMANDS: &str = "{before-help}{about-with-newline}\n用法：{usage}\n\n命令：\n{subcommands}\n选项：\n{options}{after-help}";
const ZH_HELP_TEMPLATE_POSITIONALS: &str = "{before-help}{about-with-newline}\n用法：{usage}\n\n参数：\n{positionals}\n选项：\n{options}{after-help}";
const ZH_HELP_TEMPLATE_OPTIONS: &str =
    "{before-help}{about-with-newline}\n用法：{usage}\n\n选项：\n{options}{after-help}";

fn localize_command_chrome(command: Command, locale: Locale, root: bool) -> Command {
    if !locale.is_chinese() {
        return command;
    }

    let command =
        command.mut_subcommands(|subcommand| localize_command_chrome(subcommand, locale, false));
    let has_subcommands = command.get_subcommands().next().is_some();
    let has_positionals = command.get_positionals().next().is_some();
    let template = match (has_subcommands, has_positionals) {
        (true, true) => ZH_HELP_TEMPLATE_FULL,
        (true, false) => ZH_HELP_TEMPLATE_COMMANDS,
        (false, true) => ZH_HELP_TEMPLATE_POSITIONALS,
        (false, false) => ZH_HELP_TEMPLATE_OPTIONS,
    };

    let command = command
        .disable_help_subcommand(true)
        .disable_help_flag(true)
        .hide_possible_values(true)
        .help_template(template)
        .arg(
            Arg::new("help")
                .short('h')
                .long("help")
                .action(ArgAction::Help)
                .help("显示帮助"),
        );

    if root {
        command.disable_version_flag(true).arg(
            Arg::new("version")
                .short('V')
                .long("version")
                .global(true)
                .action(ArgAction::Version)
                .help("显示版本"),
        )
    } else {
        command
    }
}

fn global_args(locale: Locale) -> Vec<Arg> {
    vec![
        value_arg(
            "cwd",
            "cwd",
            "DIR",
            locale.text(
                "Change working directory before loading configuration",
                "在加载配置前更改工作目录",
            ),
        )
        .short('C'),
        value_arg(
            "config-file",
            "config-file",
            "FILE",
            locale.text(
                "Load an explicit trusted configuration file",
                "加载指定的可信配置文件",
            ),
        )
        .alias("config"),
        value_arg(
            "profile",
            "profile",
            "NAME",
            locale.text("Load a named configuration profile", "加载具名配置方案"),
        )
        .short('p'),
        value_arg(
            "provider",
            "provider",
            "ID",
            locale.text(
                "Override the configured model provider",
                "覆盖已配置的模型服务商",
            ),
        ),
        value_arg(
            "model",
            "model",
            "MODEL",
            locale.text("Override the configured model", "覆盖已配置的模型"),
        )
        .short('m'),
        value_arg(
            "reasoning-effort",
            "reasoning-effort",
            "LEVEL",
            locale.text("Set model reasoning effort", "设置模型推理强度"),
        )
        .value_parser([
            "default", "auto", "none", "off", "low", "medium", "high", "xhigh", "max",
        ]),
        value_arg(
            "agent",
            "agent",
            "ID",
            locale.text("Select an Agent", "选择智能体"),
        ),
        value_arg(
            "context",
            "context",
            "ID",
            locale.text(
                "Select or mount a Cognitive Context",
                "选择或挂载认知上下文",
            ),
        ),
        value_arg(
            "session",
            "session",
            "ID",
            locale.text("Reattach an existing Session", "重新连接现有会话"),
        ),
        value_arg(
            "harness",
            "harness",
            "ID@VERSION",
            locale.text(
                "Select an exact installed Harness for the initial Evaluation",
                "为首次求值选择已安装领域程序包的精确版本",
            ),
        ),
        value_arg(
            "sandbox",
            "sandbox",
            "MODE",
            locale.text("Set the command sandbox mode", "设置命令沙箱模式"),
        )
        .short('s')
        .value_parser(["workspace-write", "full-access", "danger-full-access"]),
        value_arg(
            "approval",
            "approval",
            "MODE",
            locale.text("Set the approval policy", "设置权限审批策略"),
        )
        .short('a')
        .value_parser(["human", "ask", "auto", "auto-review", "never", "deny"]),
        value_arg(
            "add-dir",
            "add-dir",
            "DIR",
            locale.text(
                "Add an additional readable and writable Workspace directory",
                "添加额外的可读写工作区目录",
            ),
        )
        .action(ArgAction::Append),
        Arg::new("network")
            .long("network")
            .global(true)
            .num_args(0..=1)
            .require_equals(true)
            .default_missing_value("true")
            .value_name("BOOL")
            .value_parser(["true", "false", "1", "0", "yes", "no", "on", "off"])
            .help(locale.text(
                "Allow sandboxed commands to access the network",
                "允许沙箱命令访问网络",
            )),
        value_arg(
            "set",
            "set",
            "KEY=VALUE",
            locale.text("Override one configuration value", "覆盖单个配置值"),
        )
        .short('c')
        .action(ArgAction::Append),
        value_arg(
            "log-level",
            "log-level",
            "FILTER",
            locale.text("Override the tracing filter", "覆盖日志过滤器"),
        ),
        value_arg(
            "theme",
            "theme",
            "THEME",
            locale.text("Select the TUI color theme", "选择终端界面颜色主题"),
        )
        .value_parser(["system", "mono", "iris", "cyan", "coral", "no-color"]),
        value_arg(
            "language",
            "language",
            "LANGUAGE",
            locale.text("Select the user-interface language", "选择用户界面语言"),
        )
        .alias("lang")
        .value_parser(["auto", "en", "zh-CN"]),
        value_arg(
            "format",
            "format",
            "FORMAT",
            locale.text(
                "Select management-command output format",
                "选择管理命令输出格式",
            ),
        )
        .value_parser(["human", "json"]),
        value_arg(
            "enable-experimental",
            "enable-experimental",
            "FEATURE",
            locale.text(
                "Enable one compiled experimental feature for this process",
                "为当前进程启用一个已编译的实验功能",
            ),
        )
        .action(ArgAction::Append),
        switch_arg(
            "tui",
            "tui",
            locale.text("Force the fullscreen terminal UI", "强制使用全屏终端界面"),
        )
        .conflicts_with("plain"),
        switch_arg(
            "plain",
            "plain",
            locale.text("Use the classic line-oriented terminal", "使用经典行式终端"),
        )
        .conflicts_with("tui"),
    ]
}

fn value_arg(id: &'static str, long: &'static str, value: &'static str, help: &'static str) -> Arg {
    Arg::new(id)
        .long(long)
        .global(true)
        .value_name(value)
        .help(help)
}

fn local_value_arg(
    id: &'static str,
    long: &'static str,
    value: &'static str,
    help: &'static str,
) -> Arg {
    Arg::new(id).long(long).value_name(value).help(help)
}

fn switch_arg(id: &'static str, long: &'static str, help: &'static str) -> Arg {
    Arg::new(id)
        .long(long)
        .global(true)
        .action(ArgAction::SetTrue)
        .help(help)
}

fn local_switch_arg(id: &'static str, long: &'static str, help: &'static str) -> Arg {
    Arg::new(id)
        .long(long)
        .action(ArgAction::SetTrue)
        .help(help)
}

fn prompt_arg(value_name: &'static str, minimum: usize, maximum: Option<usize>) -> Arg {
    let arg = Arg::new("prompt")
        .value_name(value_name)
        .required(minimum > 0);
    match maximum {
        Some(maximum) => arg.num_args(minimum..=maximum),
        None => arg.num_args(minimum..),
    }
}

fn output_examples(locale: Locale, command: Command, examples: &'static str) -> Command {
    if locale.is_chinese() {
        command.after_help(examples.replacen("Examples:", "示例：", 1).replacen(
            "Example:",
            "示例：",
            1,
        ))
    } else {
        command.after_help(examples)
    }
}

fn exec_command(locale: Locale) -> Command {
    output_examples(
        locale,
        Command::new("exec")
            .about(locale.text(
                "Run one prompt and print the final reply",
                "执行一次提示并输出最终回复",
            ))
            .arg(
                prompt_arg("PROMPT", 1, None)
                    .help(locale.text("Prompt to send to the Agent", "要发送给智能体的提示")),
            ),
        "Examples:\n  morphz exec explain this repository\n  morphz exec -- --text-that-starts-with-a-dash",
    )
}

fn resume_command(name: &'static str, locale: Locale) -> Command {
    output_examples(
        locale,
        Command::new(name)
            .about(locale.text(
                "Reattach an existing or recently active Session",
                "重新连接现有或最近活跃的会话",
            ))
            .long_about(locale.text(
                "Reattach a Session without changing its identity. With no ID, resumes the most recently active matching Session.",
                "在不改变会话身份的前提下重新连接。不指定标识时，默认继续最近活跃的匹配会话。",
            ))
            .arg(local_switch_arg(
                "last",
                "last",
                locale.text(
                    "Resume the most recently active matching Session",
                    "继续最近活跃的匹配会话",
                ),
            ))
            .arg(
                prompt_arg("[SESSION] [PROMPT]", 0, None)
                    .help(locale.text(
                        "Optional Session ID followed by an optional prompt",
                        "可选的会话标识，之后可跟可选提示",
                    )),
            ),
        "Examples:\n  morphz resume\n  morphz resume session_123\n  morphz resume session_123 continue the task\n  morphz resume --context=context-default",
    )
}

fn serve_command(locale: Locale) -> Command {
    output_examples(
        locale,
        Command::new("serve")
            .about(locale.text(
                "Start the HTTP/WebSocket runtime and embedded Dashboard",
                "启动网络运行时和内置控制台",
            ))
            .long_about(locale.text(
                "Start the HTTP/WebSocket runtime and embedded Dashboard. Loopback addresses may run without Dashboard authentication; non-loopback addresses require MORPHZ_DASHBOARD_TOKEN.",
                "启动 HTTP/WebSocket 运行时和内置控制台。环回地址可以不启用控制台认证；非环回地址需要 MORPHZ_DASHBOARD_TOKEN。",
            ))
            .arg(local_value_arg(
                "bind",
                "bind",
                "ADDR",
                locale.text("Listen address", "监听地址"),
            ))
            .arg(local_value_arg(
                "coordination-mesh",
                "coordination-mesh",
                "SOURCE",
                locale.text(
                    "Join a Coordination Mesh from static:URL,URL or file:PATH",
                    "使用 static:URL,URL 或 file:PATH 加入 Coordination Mesh",
                ),
            )),
        "Examples:\n  morphz serve\n  morphz serve --bind=127.0.0.1:9090\n  morphz serve --coordination-mesh=static:http://10.0.0.11:18804,http://10.0.0.12:18804\n  morphz serve --coordination-mesh=file:/etc/morphz/mesh.toml\n  MORPHZ_DASHBOARD_TOKEN=replace-with-a-secret morphz serve --bind=0.0.0.0:18804",
    )
}

fn dashboard_command(locale: Locale) -> Command {
    output_examples(
        locale,
        Command::new("dashboard")
            .about(locale.text(
                "Start the Dashboard and open it in the default browser",
                "启动控制台并在默认浏览器中打开",
            ))
            .long_about(locale.text(
                "Start the embedded Dashboard with a cryptographically random temporary authentication token and open its local URL in the default browser.",
                "使用密码学安全的随机临时认证令牌启动内置控制台，并在默认浏览器中打开本地地址。",
            ))
            .arg(local_value_arg(
                "bind",
                "bind",
                "ADDR",
                locale.text("Listen address", "监听地址"),
            ))
            .arg(local_switch_arg(
                "no-open",
                "no-open",
                locale.text(
                    "Print the Dashboard URL without opening a browser",
                    "只输出控制台地址，不打开浏览器",
                ),
            )),
        "Examples:\n  morphz dashboard\n  morphz dashboard --no-open\n  morphz dashboard --bind=0.0.0.0:18804",
    )
}

fn setup_command(locale: Locale) -> Command {
    output_examples(
        locale,
        Command::new("setup")
            .about(locale.text(
                "Open guided model provider setup",
                "打开模型服务商配置向导",
            ))
            .long_about(locale.text(
                "Start the embedded Dashboard directly in guided model provider setup. Use --tui for the fullscreen terminal wizard on SSH or systems without a browser.",
                "启动内置控制台并直接进入模型服务商配置向导。在 SSH 或没有浏览器的环境中，使用 --tui 启动全屏终端向导。",
            ))
            .arg(local_value_arg(
                "bind",
                "bind",
                "ADDR",
                locale.text("Dashboard listen address", "控制台监听地址"),
            ).conflicts_with("tui"))
            .arg(local_switch_arg(
                "no-open",
                "no-open",
                locale.text(
                    "Print the Setup URL without opening a browser",
                    "只输出配置向导地址，不打开浏览器",
                ),
            ).conflicts_with("tui")),
        "Examples:\n  morphz setup\n  morphz setup --tui\n  morphz setup --no-open --bind=127.0.0.1:9090",
    )
}

fn edge_command(locale: Locale) -> Command {
    Command::new("edge")
        .about(locale.text(
            "Pair and run an outbound Execution Node",
            "配对并运行主动出站的执行节点",
        ))
        .args(crate::edge_command_schema::edge_shared_global_args(locale))
        .subcommands(crate::edge_command_schema::edge_execution_subcommands(
            locale,
        ))
        .subcommands([
            output_examples(
                locale,
                Command::new("pairing-code")
                    .about(locale.text(
                        "Create a short-lived pairing code for the current Principal",
                        "为当前身份创建短期执行节点配对码",
                    ))
                    .arg(local_value_arg(
                        "ttl",
                        "ttl",
                        "SECONDS",
                        locale.text("Pairing code lifetime", "配对码有效秒数"),
                    )),
                "Example:\n  morphz edge pairing-code --ttl=300",
            ),
            output_examples(
                locale,
                Command::new("nodes").about(locale.text(
                    "List Execution Nodes owned by the current Principal",
                    "列出当前身份拥有的执行节点",
                )),
                "Example:\n  morphz edge nodes --format=json",
            ),
            output_examples(
                locale,
                Command::new("revoke")
                    .about(
                        locale.text("Revoke one paired Execution Node", "撤销一个已配对执行节点"),
                    )
                    .arg(
                        prompt_arg("NODE_ID", 1, Some(1))
                            .help(locale.text("Execution Node ID", "执行节点标识")),
                    )
                    .arg(
                        local_value_arg(
                            "revision",
                            "revision",
                            "N",
                            locale.text("Expected Node revision", "预期的节点版本"),
                        )
                        .required(true),
                    ),
                "Example:\n  morphz edge revoke node_123 --revision=4",
            ),
        ])
}

fn execution_command(locale: Locale) -> Command {
    Command::new("execution")
        .about(locale.text(
            "Inspect and control durable physical Execution Jobs",
            "检查和控制持久化物理执行任务",
        ))
        .subcommands([
            Command::new("list")
                .arg(local_value_arg(
                    "cursor",
                    "cursor",
                    "CURSOR",
                    locale.text("Continue the preceding page", "继续读取上一页"),
                ))
                .about(locale.text("List Execution Jobs", "列出物理执行任务"))
                .arg(local_value_arg(
                    "context-id",
                    "context-id",
                    "ID",
                    locale.text("Filter by Context", "按上下文筛选"),
                ))
                .arg(local_value_arg(
                    "thread-id",
                    "thread-id",
                    "ID",
                    locale.text("Filter by Thread", "按线程筛选"),
                ))
                .arg(local_value_arg(
                    "target-id",
                    "target-id",
                    "ID",
                    locale.text("Filter by Execution Target", "按执行节点筛选"),
                ))
                .arg(local_switch_arg(
                    "include-terminal",
                    "include-terminal",
                    locale.text("Include terminal Jobs", "包含已结束任务"),
                ))
                .arg(local_value_arg(
                    "limit",
                    "limit",
                    "N",
                    locale.text("Maximum rows", "最大返回条数"),
                )),
            Command::new("show")
                .about(locale.text("Inspect one Execution Job", "查看一个物理执行任务"))
                .arg(
                    prompt_arg("JOB_ID", 1, Some(1))
                        .help(locale.text("Execution Job ID", "物理执行任务标识")),
                ),
            Command::new("output")
                .about(locale.text(
                    "Read durable stdout/stderr chunks for one Job",
                    "读取一个任务持久化的标准输出和错误输出",
                ))
                .arg(
                    prompt_arg("JOB_ID", 1, Some(1))
                        .help(locale.text("Execution Job ID", "物理执行任务标识")),
                )
                .arg(local_value_arg(
                    "after",
                    "after",
                    "SEQUENCE",
                    locale.text("Read after output sequence", "读取指定输出序号之后的内容"),
                ))
                .arg(local_value_arg(
                    "limit",
                    "limit",
                    "N",
                    locale.text("Maximum chunks", "最大输出分片数"),
                )),
            Command::new("cancel")
                .about(locale.text(
                    "Request cancellation of one Job",
                    "请求取消一个物理执行任务",
                ))
                .arg(
                    prompt_arg("JOB_ID", 1, Some(1))
                        .help(locale.text("Execution Job ID", "物理执行任务标识")),
                )
                .arg(
                    local_value_arg(
                        "revision",
                        "revision",
                        "N",
                        locale.text("Expected Job revision", "预期的任务版本"),
                    )
                    .required(true),
                )
                .arg(local_value_arg(
                    "reason",
                    "reason",
                    "TEXT",
                    locale.text("Audit reason", "审计原因"),
                )),
        ])
}

fn target_command(locale: Locale) -> Command {
    Command::new("target")
        .about(locale.text(
            "Inspect and administer Execution Targets",
            "检查和管理执行节点",
        ))
        .subcommands([
            Command::new("list").about(locale.text(
                "List Targets visible to the current Principal",
                "列出当前身份可见的执行节点",
            )),
            Command::new("show")
                .about(locale.text("Inspect one Target", "查看一个执行节点"))
                .arg(
                    prompt_arg("TARGET_ID", 1, Some(1))
                        .help(locale.text("Execution Target ID", "执行节点标识")),
                ),
            Command::new("enable")
                .about(locale.text("Enable one Target", "启用一个执行节点"))
                .arg(
                    prompt_arg("TARGET_ID", 1, Some(1))
                        .help(locale.text("Execution Target ID", "执行节点标识")),
                )
                .arg(
                    local_value_arg(
                        "revision",
                        "revision",
                        "N",
                        locale.text("Expected Target revision", "预期的执行节点版本"),
                    )
                    .required(true),
                ),
            Command::new("disable")
                .about(locale.text("Disable one Target", "禁用一个执行节点"))
                .arg(
                    prompt_arg("TARGET_ID", 1, Some(1))
                        .help(locale.text("Execution Target ID", "执行节点标识")),
                )
                .arg(
                    local_value_arg(
                        "revision",
                        "revision",
                        "N",
                        locale.text("Expected Target revision", "预期的执行节点版本"),
                    )
                    .required(true),
                ),
            Command::new("authorize")
                .about(locale.text(
                    "Restrict a Target to an Agent, Context or Thread scope",
                    "将执行节点限制到智能体、上下文或线程范围",
                ))
                .arg(
                    prompt_arg("TARGET_ID", 1, Some(1))
                        .help(locale.text("Execution Target ID", "执行节点标识")),
                )
                .arg(
                    local_value_arg(
                        "scope",
                        "scope",
                        "KIND",
                        locale.text(
                            "Scope: agent, context or thread",
                            "范围：agent、context 或 thread",
                        ),
                    )
                    .required(true)
                    .value_parser(["agent", "context", "thread"]),
                )
                .arg(
                    local_value_arg(
                        "scope-id",
                        "scope-id",
                        "ID",
                        locale.text("Stable ID of the selected scope", "所选范围的稳定标识"),
                    )
                    .required(true),
                ),
            Command::new("authorizations")
                .about(locale.text(
                    "List scoped Target authorizations",
                    "列出执行节点的范围授权",
                ))
                .arg(
                    prompt_arg("TARGET_ID", 0, Some(1))
                        .help(locale.text("Optional Execution Target ID", "可选的执行节点标识")),
                ),
            Command::new("revoke-authorization")
                .about(locale.text(
                    "Revoke one scoped Target authorization",
                    "撤销一个执行节点范围授权",
                ))
                .arg(
                    prompt_arg("AUTHORIZATION_ID", 1, Some(1)).help(
                        locale.text("Scoped Target authorization ID", "执行节点范围授权标识"),
                    ),
                )
                .arg(
                    local_value_arg(
                        "revision",
                        "revision",
                        "N",
                        locale.text("Expected authorization revision", "预期的授权版本"),
                    )
                    .required(true),
                )
                .arg(local_value_arg(
                    "reason",
                    "reason",
                    "TEXT",
                    locale.text("Audit reason", "审计原因"),
                )),
        ])
}

fn capability_lease_command(locale: Locale) -> Command {
    Command::new("lease")
        .about(locale.text(
            "Inspect and revoke Target capability leases",
            "检查和撤销执行节点能力租约",
        ))
        .subcommands([
            Command::new("list")
                .arg(local_value_arg(
                    "cursor",
                    "cursor",
                    "CURSOR",
                    locale.text("Continue the preceding page", "继续读取上一页"),
                ))
                .arg(local_value_arg(
                    "limit",
                    "limit",
                    "N",
                    locale.text("Page size (1..200)", "每页条数（1..200）"),
                ))
                .about(locale.text("List active capability leases", "列出有效的能力租约"))
                .arg(local_value_arg(
                    "target-id",
                    "target-id",
                    "ID",
                    locale.text("Filter by Target", "按执行节点筛选"),
                ))
                .arg(local_value_arg(
                    "thread-id",
                    "thread-id",
                    "ID",
                    locale.text("Filter by Thread", "按线程筛选"),
                )),
            Command::new("revoke")
                .about(locale.text("Revoke one capability lease", "撤销一个能力租约"))
                .arg(
                    prompt_arg("LEASE_ID", 1, Some(1))
                        .help(locale.text("Capability lease ID", "能力租约标识")),
                )
                .arg(
                    local_value_arg(
                        "revision",
                        "revision",
                        "N",
                        locale.text("Expected lease revision", "预期的租约版本"),
                    )
                    .required(true),
                )
                .arg(local_value_arg(
                    "reason",
                    "reason",
                    "TEXT",
                    locale.text("Audit reason", "审计原因"),
                )),
        ])
}

fn provider_command(locale: Locale) -> Command {
    Command::new("provider")
        .about(locale.text("Inspect and verify model providers", "检查并验证模型服务商"))
        .subcommands([
            output_examples(
                locale,
                Command::new("list").about(locale.text(
                    "List catalog and configured providers",
                    "列出目录和已配置的模型服务商",
                )),
                "Example:\n  morphz provider list --format=json",
            ),
            output_examples(
                locale,
                Command::new("test")
                    .about(locale.text(
                        "Verify a provider catalog, stream and tool call",
                        "验证模型服务商的目录、流式响应和工具调用",
                    ))
                    .arg(
                        prompt_arg("PROVIDER", 0, Some(1))
                            .help(locale.text("Provider ID to test", "要测试的模型服务商标识")),
                    ),
                "Examples:\n  morphz provider test\n  morphz provider test anthropic",
            ),
            Command::new("show")
                .about(locale.text(
                    "Show one effective Provider Instance",
                    "查看一个有效模型服务实例",
                ))
                .arg(
                    prompt_arg("PROVIDER", 1, Some(1))
                        .help(locale.text("Provider Instance ID", "模型服务实例标识")),
                ),
            Command::new("set")
                .about(locale.text(
                    "Validate and persist a Provider Instance TOML file",
                    "校验并保存模型服务实例 TOML 文件",
                ))
                .arg(prompt_arg("PROVIDER FILE", 2, Some(2)).help(locale.text(
                    "Provider Instance ID followed by its TOML object file",
                    "模型服务实例标识及其 TOML 对象文件",
                ))),
            Command::new("account")
                .about(locale.text(
                    "Manage provider authentication accounts",
                    "管理模型服务认证账号",
                ))
                .subcommands([
                    output_examples(
                        locale,
                        Command::new("list").about(locale.text(
                            "List account configuration and runtime state",
                            "列出账号配置和运行时状态",
                        )),
                        "Example:\n  morphz provider account list --format=json",
                    ),
                    Command::new("login")
                        .about(locale.text("Start an OAuth login", "开始 OAuth 登录"))
                        .arg(
                            prompt_arg("ACCOUNT", 1, Some(1))
                                .help(locale.text("Auth Account ID", "认证账号标识")),
                        ),
                    Command::new("complete")
                        .about(
                            locale.text("Complete or poll an OAuth login", "完成或轮询 OAuth 登录"),
                        )
                        .arg(
                            prompt_arg("LOGIN_ID", 1, Some(1))
                                .help(locale.text("OAuth login attempt ID", "OAuth 登录尝试标识")),
                        )
                        .arg(local_value_arg(
                            "code",
                            "code",
                            "CODE",
                            locale.text("Authorization code", "授权码"),
                        ))
                        .arg(local_value_arg(
                            "state",
                            "state",
                            "STATE",
                            locale.text("Returned OAuth state", "回传的 OAuth state"),
                        ))
                        .arg(local_switch_arg(
                            "poll",
                            "poll",
                            locale.text("Poll a device-code login", "轮询设备码登录"),
                        )),
                    Command::new("logout")
                        .about(locale.text("Revoke a stored OAuth login", "注销 OAuth 登录"))
                        .arg(
                            prompt_arg("ACCOUNT", 1, Some(1))
                                .help(locale.text("Auth Account ID", "认证账号标识")),
                        ),
                    Command::new("set")
                        .about(locale.text(
                            "Validate and persist non-secret Auth Account TOML",
                            "校验并保存不含 Secret 的 Auth Account TOML",
                        ))
                        .arg(prompt_arg("ACCOUNT FILE", 2, Some(2)).help(locale.text(
                            "Auth Account ID followed by its non-secret TOML metadata file",
                            "认证账号标识及其不含 Secret 的 TOML 元数据文件",
                        ))),
                    Command::new("enable")
                        .about(locale.text("Enable one account", "启用账号"))
                        .arg(
                            prompt_arg("ACCOUNT", 1, Some(1))
                                .help(locale.text("Auth Account ID", "认证账号标识")),
                        )
                        .arg(local_value_arg(
                            "revision",
                            "revision",
                            "N",
                            locale.text("Expected runtime revision", "预期运行时版本"),
                        )),
                    Command::new("disable")
                        .about(locale.text("Disable one account", "禁用账号"))
                        .arg(
                            prompt_arg("ACCOUNT", 1, Some(1))
                                .help(locale.text("Auth Account ID", "认证账号标识")),
                        )
                        .arg(local_value_arg(
                            "revision",
                            "revision",
                            "N",
                            locale.text("Expected runtime revision", "预期运行时版本"),
                        )),
                    Command::new("test")
                        .about(locale.text(
                            "Diagnose one account through a compatible Model Route",
                            "通过兼容的模型路由诊断一个认证账号",
                        ))
                        .arg(
                            prompt_arg("ACCOUNT", 1, Some(1))
                                .help(locale.text("Auth Account ID", "认证账号标识")),
                        )
                        .arg(local_value_arg(
                            "route",
                            "route",
                            "ROUTE",
                            locale.text("Optional logical Model Route", "可选的逻辑模型路由"),
                        )),
                ]),
        ])
        .after_help(locale.text(
            "Run `morphz provider <COMMAND> --help` for command-specific help.",
            "运行 `morphz provider <COMMAND> --help` 查看具体命令的帮助。",
        ))
}

fn model_command(locale: Locale) -> Command {
    Command::new("model")
        .about(locale.text("Discover or select models", "发现或选择模型"))
        .subcommands([
            output_examples(
                locale,
                Command::new("list").about(locale.text(
                    "List models exposed by a provider",
                    "列出模型服务商提供的模型",
                )),
                "Examples:\n  morphz model list\n  morphz model list --provider=anthropic",
            ),
            output_examples(
                locale,
                Command::new("use")
                    .about(locale.text(
                        "Persist the default provider and model",
                        "保存默认模型服务商和模型",
                    ))
                    .arg(prompt_arg("[PROVIDER/]MODEL", 1, Some(1)).help(locale.text(
                        "Model selection",
                        "模型选择",
                    ))),
                "Examples:\n  morphz model use k3\n  morphz model use coding\n  morphz model use custom/model-name",
            ),
            Command::new("refresh")
                .about(locale.text(
                    "Refresh and verify the remote catalog for one Model Route",
                    "刷新并验证一个模型路由的远端目录",
                ))
                .arg(
                    prompt_arg("ROUTE", 0, Some(1))
                        .help(locale.text("Optional Model Route alias", "可选的模型路由别名")),
                )
                .arg(local_value_arg(
                    "account",
                    "account",
                    "ACCOUNT",
                    locale.text("Pin one Auth Account", "固定一个认证账号"),
                )),
            Command::new("route")
                .about(locale.text("Manage logical Model Routes", "管理逻辑模型路由"))
                .subcommands([
                    Command::new("list")
                        .about(locale.text("List effective Model Routes", "列出有效模型路由")),
                    Command::new("show")
                        .about(locale.text("Show one Model Route", "查看模型路由"))
                        .arg(
                            prompt_arg("ROUTE", 1, Some(1))
                                .help(locale.text("Logical Model Route ID", "逻辑模型路由标识")),
                        ),
                    Command::new("set")
                        .about(locale.text(
                            "Validate and persist a Model Route TOML file",
                            "校验并保存模型路由 TOML 文件",
                        ))
                        .arg(prompt_arg("ROUTE FILE", 2, Some(2)).help(locale.text(
                            "Logical Model Route ID followed by its TOML object file",
                            "逻辑模型路由标识及其 TOML 对象文件",
                        ))),
                    Command::new("test")
                        .about(locale.text(
                            "Diagnose route resolution, account auth and provider health",
                            "诊断路由解析、账号认证和模型服务健康状态",
                        ))
                        .arg(
                            prompt_arg("ROUTE", 1, Some(1))
                                .help(locale.text("Logical Model Route", "逻辑模型路由")),
                        )
                        .arg(local_value_arg(
                            "account",
                            "account",
                            "ACCOUNT",
                            locale.text("Pin one Auth Account", "固定一个认证账号"),
                        )),
                ]),
        ])
        .after_help(locale.text(
            "Run `morphz model <COMMAND> --help` for command-specific help.",
            "运行 `morphz model <COMMAND> --help` 查看具体命令的帮助。",
        ))
}

fn profile_command(locale: Locale) -> Command {
    Command::new("profile")
        .about(locale.text(
            "Inspect or select configuration profiles",
            "检查或选择配置方案",
        ))
        .subcommands([
            output_examples(
                locale,
                Command::new("list")
                    .about(locale.text("List available profiles", "列出可用的配置方案")),
                "Example:\n  morphz profile list --format=json",
            ),
            output_examples(
                locale,
                Command::new("show")
                    .about(locale.text(
                        "Show the resolved contents of a profile",
                        "显示配置方案的解析结果",
                    ))
                    .arg(
                        prompt_arg("NAME", 1, Some(1))
                            .help(locale.text("Profile name", "配置方案名称")),
                    ),
                "Example:\n  morphz profile show work",
            ),
            output_examples(
                locale,
                Command::new("use")
                    .about(locale.text("Select the default profile", "选择默认配置方案"))
                    .arg(
                        prompt_arg("NAME", 1, Some(1))
                            .help(locale.text("Profile name", "配置方案名称")),
                    ),
                "Example:\n  morphz profile use work",
            ),
        ])
        .after_help(locale.text(
            "Run `morphz profile <COMMAND> --help` for command-specific help.",
            "运行 `morphz profile <COMMAND> --help` 查看具体命令的帮助。",
        ))
}

fn context_command(locale: Locale) -> Command {
    Command::new("context")
        .about(locale.text(
            "Inspect persistent Cognitive Contexts",
            "检查持久认知上下文",
        ))
        .subcommands([
            output_examples(
                locale,
                Command::new("list")
                    .about(locale.text("List Cognitive Contexts", "列出认知上下文"))
                    .arg(local_value_arg("cursor", "cursor", "CURSOR", locale.text("Continue the preceding page", "继续读取上一页")))
                    .arg(local_value_arg("limit", "limit", "N", locale.text("Page size (1..200)", "每页条数（1..200）")))
                    .arg(local_switch_arg(
                        "include-archived",
                        "include-archived",
                        locale.text("Include archived Contexts", "包含已归档的上下文"),
                    )),
                "Example:\n  morphz context list --format=json",
            ),
            output_examples(
                locale,
                Command::new("show")
                    .about(locale.text("Show one Cognitive Context", "显示一个认知上下文"))
                    .arg(prompt_arg("ID", 0, Some(1)).help(locale.text(
                        "Context ID; defaults to --context",
                        "上下文标识；默认使用 --context",
                    ))),
                "Example:\n  morphz context show context-default",
            ),
            output_examples(
                locale,
                Command::new("status")
                    .about(locale.text(
                        "Show Context state, Sessions and active work",
                        "显示上下文状态、会话和活跃工作",
                    ))
                    .arg(prompt_arg("ID", 0, Some(1)).help(locale.text(
                        "Context ID; defaults to --context",
                        "上下文标识；默认使用 --context",
                    ))),
                "Example:\n  morphz context status context-default",
            ),
            output_examples(
                locale,
                Command::new("audit")
                    .about(locale.text(
                        "Verify the Context Mind projection by replaying Events",
                        "通过事件回放验证上下文的认知投影",
                    ))
                    .arg(prompt_arg("ID", 0, Some(1)).help(locale.text(
                        "Context ID; defaults to --context",
                        "上下文标识；默认使用 --context",
                    ))),
                "Example:\n  morphz context audit context-default",
            ),
            Command::new("recall-index")
                .about(locale.text(
                    "Inspect or rebuild the derived lexical Recall index",
                    "检查或重建派生的词法召回索引",
                ))
                .subcommands([
                    output_examples(
                        locale,
                        Command::new("inspect")
                            .about(locale.text(
                                "Show Recall index capability and document counts",
                                "显示召回索引能力与文档数量",
                            ))
                            .arg(prompt_arg("ID", 0, Some(1)).help(locale.text(
                                "Context ID; defaults to --context",
                                "上下文标识；默认使用 --context",
                            ))),
                        "Example:\n  morphz context recall-index inspect context-default --format=json",
                    ),
                    output_examples(
                        locale,
                        Command::new("rebuild")
                            .about(locale.text(
                                "Rebuild the derived Recall index from Events and Mind",
                                "根据持久化事件与认知重建派生的召回索引",
                            ))
                            .arg(prompt_arg("ID", 0, Some(1)).help(locale.text(
                                "Context ID; defaults to --context",
                                "上下文标识；默认使用 --context",
                            ))),
                        "Example:\n  morphz context recall-index rebuild context-default --format=json",
                    ),
                ]),
            Command::new("recall")
                .subcommand_required(true)
                .arg_required_else_help(true)
                .about(locale.text(
                    "Search Context memory or traverse one Mind Frame lineage",
                    "搜索上下文记忆或遍历一个认知帧的血缘",
                ))
                .subcommands([
                    output_examples(
                        locale,
                        Command::new("search")
                            .about(locale.text(
                                "Search indexed Event and Mind Frame documents",
                                "搜索已索引的事件与认知帧文档",
                            ))
                            .arg(prompt_arg("QUERY", 0, None).help(locale.text(
                                "Optional Unicode lexical query",
                                "可选 Unicode 词法查询",
                            )))
                            .arg(local_value_arg(
                                "limit",
                                "limit",
                                "N",
                                locale.text("Maximum matches", "最大匹配数量"),
                            ))
                            .arg(local_value_arg(
                                "since",
                                "since",
                                "RFC3339",
                                locale.text(
                                    "Inclusive Event start time",
                                    "事件起始时间（包含）",
                                ),
                            ))
                            .arg(local_value_arg(
                                "until",
                                "until",
                                "RFC3339",
                                locale.text(
                                    "Exclusive Event end time",
                                    "事件结束时间（不包含）",
                                ),
                            ))
                            .arg(local_value_arg(
                                "cursor",
                                "cursor",
                                "CURSOR",
                                locale.text(
                                    "Opaque continuation cursor",
                                    "不透明的续页游标",
                                ),
                            )),
                        "Examples:\n  morphz context recall search \"沙箱 权限\" --limit=20 --format=json\n  morphz context recall search --since=2026-08-04T00:00:00+08:00 --until=2026-08-05T00:00:00+08:00 --format=json",
                    ),
                    output_examples(
                        locale,
                        Command::new("frame")
                            .about(locale.text(
                                "Traverse Mind Frame sources and relations",
                                "遍历认知帧的来源与关系",
                            ))
                            .arg(prompt_arg("FRAME", 1, Some(1)).help(locale.text(
                                "Mind Frame ID",
                                "认知帧标识",
                            )))
                            .arg(local_value_arg(
                                "depth",
                                "depth",
                                "N",
                                locale.text("Traversal depth, 0..4", "遍历深度，范围 0..4"),
                            ))
                            .arg(local_value_arg(
                                "direction",
                                "direction",
                                "DIRECTION",
                                locale.text(
                                    "ancestors, descendants or both",
                                    "向上游、向下游或双向遍历",
                                ),
                            ))
                            .arg(local_value_arg(
                                "max-nodes",
                                "max-nodes",
                                "N",
                                locale.text("Maximum nodes, 1..128", "最大节点数，范围 1..128"),
                            ))
                            .arg(local_value_arg(
                                "cursor",
                                "cursor",
                                "CURSOR",
                                locale.text("Opaque continuation cursor", "不透明的续页游标"),
                            ))
                            .arg(local_switch_arg(
                                "include-events",
                                "include-events",
                                locale.text(
                                    "Include complete Event source bodies",
                                    "包含完整的事件来源正文",
                                ),
                            ))
                            .arg(local_switch_arg(
                                "no-bodies",
                                "no-bodies",
                                locale.text("Omit Mind Frame bodies", "省略认知帧正文"),
                            )),
                        "Example:\n  morphz context recall frame memory/sandbox --depth=2 --direction=ancestors --format=json",
                    ),
                ]),
        ])
        .after_help(locale.text(
            "Run `morphz context <COMMAND> --help` for command-specific help.",
            "运行 `morphz context <COMMAND> --help` 查看具体命令的帮助。",
        ))
}

fn scheduler_command(locale: Locale) -> Command {
    Command::new("scheduler")
        .about(locale.text(
            "Inspect authoritative Scheduler state",
            "检查权威调度器状态",
        ))
        .subcommands([
            output_examples(
                locale,
                Command::new("show")
                    .about(locale.text(
                        "Show Threads, activations, jobs, approvals and schedules",
                        "显示线程、求值、作业、审批和调度计划",
                    ))
                    .arg(local_switch_arg(
                        "include-terminal",
                        "include-terminal",
                        locale.text(
                            "Include terminal Scheduler records",
                            "包含已终止的调度器记录",
                        ),
                    ))
                    .arg(
                        local_value_arg(
                            "limit",
                            "limit",
                            "N",
                            locale.text("Limit Scheduler history", "限制调度器历史数量"),
                        )
                            .value_parser(StringValueParser::new().try_map(move |value| {
                                value
                                    .parse::<usize>()
                                    .ok()
                                    .filter(|value| (1..=2_000).contains(value))
                                    .map(|_| value.clone())
                                    .ok_or_else(|| {
                                        locale
                                            .text(
                                                "must be an integer in 1..=2000",
                                                "必须是 1 到 2000 之间的整数",
                                            )
                                            .to_string()
                                    })
                            })),
                    ),
                "Example:\n  morphz scheduler show --context=context-default --include-terminal --limit=50",
            ),
            scheduler_thread_command(locale),
        ])
        .after_help(locale.text(
            "Run `morphz scheduler <COMMAND> --help` for command-specific help.",
            "运行 `morphz scheduler <COMMAND> --help` 查看具体命令的帮助。",
        ))
}

fn scheduler_thread_command(locale: Locale) -> Command {
    let lifecycle_command = |name: &'static str, english: &'static str, chinese: &'static str| {
        output_examples(
            locale,
            Command::new(name)
                .about(locale.text(english, chinese))
                .arg(local_value_arg(
                    "expected-revision",
                    "expected-revision",
                    "N",
                    locale.text(
                        "Require one exact Thread revision (defaults to the current revision)",
                        "要求匹配精确线程修订号（默认读取当前修订号）",
                    ),
                ))
                .arg(local_value_arg(
                    "reason",
                    "reason",
                    "TEXT",
                    locale.text("Record an auditable control reason", "记录可审计的控制原因"),
                ))
                .arg(
                    prompt_arg("THREAD_ID [REASON]", 1, None)
                        .help(locale.text("Thread ID and optional reason", "线程标识和可选原因")),
                ),
            match name {
                "pause" => {
                    "Example:\n  morphz scheduler thread pause thread_123 --reason='Waiting for input'"
                }
                "resume" => "Example:\n  morphz scheduler thread resume thread_123",
                _ => {
                    "Example:\n  morphz scheduler thread cancel thread_123 --reason='No longer needed'"
                }
            },
        )
    };
    Command::new("thread")
        .subcommand_required(true)
        .arg_required_else_help(true)
        .about(locale.text(
            "Inspect and control one durable Thread",
            "检查和控制一条持久线程",
        ))
        .subcommands([
            output_examples(
                locale,
                Command::new("show")
                    .about(locale.text(
                        "Show one Thread causal chain and structured Outcome",
                        "显示一条线程的因果链和结构化结果",
                    ))
                    .arg(
                        prompt_arg("THREAD_ID", 1, Some(1))
                            .help(locale.text("Thread identity", "线程标识")),
                    ),
                "Example:\n  morphz scheduler thread show thread_123 --context=context-default",
            ),
            lifecycle_command("pause", "Pause a Thread", "暂停线程"),
            lifecycle_command("resume", "Resume a Thread", "继续线程"),
            lifecycle_command("cancel", "Cancel a Thread", "取消线程"),
            output_examples(
                locale,
                Command::new("supersede")
                    .about(locale.text(
                        "Cancel the current generation and continue with a corrected intent",
                        "取消当前代次并按修订后的要求继续",
                    ))
                    .arg(local_value_arg(
                        "expected-revision",
                        "expected-revision",
                        "N",
                        locale.text(
                            "Require one exact Thread revision (defaults to the current revision)",
                            "要求匹配精确线程修订号（默认读取当前修订号）",
                        ),
                    ))
                    .arg(local_value_arg(
                        "reason",
                        "reason",
                        "TEXT",
                        locale.text(
                            "Record an auditable supersede reason",
                            "记录可审计的替换原因",
                        ),
                    ))
                    .arg(prompt_arg("THREAD_ID INTENT", 2, None).help(locale.text(
                        "Thread identity followed by the corrected intent",
                        "线程标识以及修订后的要求",
                    ))),
                "Example:\n  morphz scheduler thread supersede thread_123 'Use the new API contract'",
            ),
        ])
        .after_help(locale.text(
            "Thread controls are revision-checked and use the same Runtime contract as the SDK and HTTP API.",
            "线程控制会校验修订号，并与 SDK、HTTP API 使用同一运行时契约。",
        ))
}

fn session_command(locale: Locale) -> Command {
    Command::new("session")
        .about(locale.text(
            "Manage Sessions within a Context",
            "管理上下文中的会话",
        ))
        .subcommands([
            output_examples(
                locale,
                Command::new("list")
                    .about(locale.text("List Sessions", "列出会话"))
                    .arg(local_value_arg("cursor", "cursor", "CURSOR", locale.text("Continue the preceding page", "继续读取上一页")))
                    .arg(local_value_arg("limit", "limit", "N", locale.text("Page size (1..200)", "每页条数（1..200）")))
                    .arg(local_switch_arg(
                        "include-archived",
                        "include-archived",
                        locale.text(
                            "Include archived Sessions",
                            "包含已归档的会话",
                        ),
                    )),
                "Examples:\n  morphz session list\n  morphz session list --context=context-default --format=json",
            ),
            output_examples(
                locale,
                Command::new("show")
                    .about(locale.text("Show one Session", "显示一个会话"))
                    .arg(prompt_arg("ID", 0, Some(1)).help(locale.text(
                        "Session ID; may also use --session",
                        "会话标识；也可使用 --session",
                    ))),
                "Example:\n  morphz session show session_123",
            ),
            output_examples(
                locale,
                Command::new("create")
                    .about(locale.text(
                        "Create a Session within a selected Context",
                        "在指定上下文中创建会话",
                    ))
                    .arg(local_value_arg(
                        "id",
                        "id",
                        "ID",
                        locale.text("Use an explicit Session ID", "使用指定的会话标识"),
                    ))
                    .arg(local_value_arg(
                        "title",
                        "title",
                        "TEXT",
                        locale.text("Set the Session title", "设置会话标题"),
                    ))
                    .arg(local_switch_arg(
                        "independent",
                        "independent",
                        locale.text(
                            "Create an independent Context seeded from the selected Mind",
                            "使用所选认知创建独立上下文",
                        ),
                    )),
                "Examples:\n  morphz session create --title='Release work'\n  morphz session create --context=context-default --independent",
            ),
            resume_command("resume", locale),
        ])
        .after_help(locale.text(
            "Run `morphz session <COMMAND> --help` for command-specific help.",
            "运行 `morphz session <COMMAND> --help` 查看具体命令的帮助。",
        ))
}

fn agent_command(locale: Locale) -> Command {
    Command::new("agent")
        .about(locale.text("Manage persistent Agents", "管理持久智能体"))
        .subcommands([
            output_examples(
                locale,
                Command::new("list")
                    .about(locale.text("List Agents", "列出智能体"))
                    .arg(local_value_arg(
                        "cursor",
                        "cursor",
                        "CURSOR",
                        locale.text("Continue the preceding page", "继续读取上一页"),
                    ))
                    .arg(local_value_arg(
                        "limit",
                        "limit",
                        "N",
                        locale.text("Page size (1..200)", "每页条数（1..200）"),
                    ))
                    .arg(local_switch_arg(
                        "include-archived",
                        "include-archived",
                        locale.text("Include archived Agents", "包含已归档的智能体"),
                    )),
                "Example:\n  morphz agent list --format=json",
            ),
            output_examples(
                locale,
                Command::new("show")
                    .about(locale.text("Show one Agent", "显示一个智能体"))
                    .arg(prompt_arg("ID", 0, Some(1)).help(locale.text(
                        "Agent ID; defaults to --agent",
                        "智能体标识；默认使用 --agent",
                    ))),
                "Example:\n  morphz agent show default-agent",
            ),
            output_examples(
                locale,
                Command::new("create")
                    .about(locale.text(
                        "Create an Agent with a Root Context and initial Session",
                        "创建带根上下文和初始会话的智能体",
                    ))
                    .arg(local_value_arg(
                        "id",
                        "id",
                        "ID",
                        locale.text("Use an explicit Agent ID", "使用指定的智能体标识"),
                    ))
                    .arg(local_value_arg(
                        "title",
                        "title",
                        "TEXT",
                        locale.text("Set the Agent title", "设置智能体标题"),
                    )),
                "Example:\n  morphz agent create --id=reviewer --title='Review Agent'",
            ),
        ])
        .after_help(locale.text(
            "Run `morphz agent <COMMAND> --help` for command-specific help.",
            "运行 `morphz agent <COMMAND> --help` 查看具体命令的帮助。",
        ))
}

fn objective_command(locale: Locale) -> Command {
    Command::new("objective")
        .about(locale.text("Manage long-lived Objectives", "管理长期目标"))
        .subcommands([
            output_examples(
                locale,
                Command::new("list")
                    .about(locale.text("List Objectives in a Context", "列出上下文中的目标"))
                    .arg(local_value_arg("cursor", "cursor", "CURSOR", locale.text("Continue the preceding page", "继续读取上一页")))
                    .arg(local_value_arg("limit", "limit", "N", locale.text("Page size (1..200)", "每页条数（1..200）")))
                    .arg(local_switch_arg(
                        "include-terminal",
                        "include-terminal",
                        locale.text(
                            "Include completed and cancelled Objectives",
                            "包含已完成和已取消的目标",
                        ),
                    )),
                "Example:\n  morphz objective list --context=context-default",
            ),
            output_examples(
                locale,
                Command::new("show")
                    .about(locale.text("Show one Objective", "显示一个目标"))
                    .arg(
                        prompt_arg("ID", 1, Some(1)).help(locale.text("Objective ID", "目标标识")),
                    ),
                "Example:\n  morphz objective show objective_123",
            ),
            output_examples(
                locale,
                Command::new("create")
                    .about(locale.text(
                        "Create and run a long-lived Objective",
                        "创建并运行长期目标",
                    ))
                    .arg(local_value_arg(
                        "id",
                        "id",
                        "ID",
                        locale.text("Use an explicit Objective ID", "使用指定的目标标识"),
                    ))
                    .arg(
                        local_value_arg(
                            "token-budget",
                            "token-budget",
                            "N",
                            locale.text(
                                "Set a positive Objective token budget",
                                "设置正数目标词元预算",
                            ),
                        )
                        .value_parser(StringValueParser::new().try_map(
                            move |value| {
                                value
                                    .parse::<u64>()
                                    .ok()
                                    .filter(|value| *value > 0)
                                    .map(|_| value.clone())
                                    .ok_or_else(|| {
                                        locale
                                            .text("must be a positive integer", "必须是正整数")
                                            .to_string()
                                    })
                            },
                        )),
                    )
                    .arg(
                        prompt_arg("GOAL", 1, None).help(locale.text("Objective goal", "目标内容")),
                    ),
                "Examples:\n  morphz objective create --token-budget=256000 build a news system\n  morphz objective create --harness=coding@1.0.0 repair the workspace",
            ),
            output_examples(
                locale,
                Command::new("edit")
                    .about(locale.text(
                        "Replace an Objective goal using revision fencing",
                        "使用修订隔离替换目标内容",
                    ))
                    .arg(prompt_arg("ID NEW_GOAL", 2, None).help(locale.text(
                        "Objective ID and replacement goal",
                        "目标标识和替换后的目标内容",
                    ))),
                "Example:\n  morphz objective edit objective_123 narrow the release scope",
            ),
            objective_lifecycle_command("pause", "Pause an Objective", locale),
            objective_lifecycle_command("resume", "Resume an Objective", locale),
            objective_lifecycle_command("cancel", "Cancel an Objective", locale),
        ])
        .after_help(locale.text(
            "Run `morphz objective <COMMAND> --help` for command-specific help.",
            "运行 `morphz objective <COMMAND> --help` 查看具体命令的帮助。",
        ))
}

fn trajectory_command(locale: Locale) -> Command {
    Command::new("trajectory")
        .subcommand_required(true)
        .arg_required_else_help(true)
        .about(locale.text(
            "Export and verify portable Agent Trajectory Bundles",
            "导出和校验可移植的智能体执行轨迹包",
        ))
        .subcommands([
            output_examples(
                locale,
                Command::new("export")
                    .about(locale.text(
                        "Export authoritative Runtime facts as an Agent Trajectory Bundle",
                        "将运行时权威事实导出为智能体执行轨迹包",
                    ))
                    .arg(
                        local_value_arg(
                            "context-id",
                            "context-id",
                            "ID",
                            locale.text("Context scope", "上下文范围"),
                        )
                        .required(true),
                    )
                    .arg(local_value_arg(
                        "objective-id",
                        "objective-id",
                        "ID",
                        locale.text("Optional Objective scope", "可选的目标范围"),
                    ))
                    .arg(
                        local_value_arg(
                            "max-events",
                            "max-events",
                            "N",
                            locale.text("Maximum exported Events", "最大导出事件数"),
                        )
                        .default_value("500"),
                    )
                    .arg(
                        local_value_arg(
                            "max-bytes",
                            "max-bytes",
                            "BYTES",
                            locale.text(
                                "Maximum serialized JSON response bytes",
                                "最大序列化 JSON 响应字节数",
                            ),
                        )
                        .default_value("2097152"),
                    )
                    .arg(local_value_arg(
                        "cursor",
                        "cursor",
                        "CURSOR",
                        locale.text(
                            "Continuation cursor from completeness.next_cursor (seq:<sequence>)",
                            "来自 completeness.next_cursor 的续读游标（seq:<sequence>）",
                        ),
                    ))
                    .arg(
                        local_value_arg(
                            "trajectory-profile",
                            "trajectory-profile",
                            "PROFILE",
                            locale.text("AT-Core, AT-Evaluation, or AT-Training", "AT-Core、AT-Evaluation 或 AT-Training"),
                        )
                        .value_parser(["AT-Core", "AT-Evaluation", "AT-Training"])
                        .default_value("AT-Core"),
                    )
                    .arg(local_switch_arg(
                        "include-user-content",
                        "include-user-content",
                        locale.text("Include user message content", "包含用户消息内容"),
                    ))
                    .arg(local_switch_arg(
                        "allow-training",
                        "allow-training",
                        locale.text(
                            "Grant training use in the exported rights declaration",
                            "在导出权限声明中允许训练用途",
                        ),
                    ))
                    .arg(local_value_arg(
                        "output",
                        "output",
                        "FILE",
                        locale.text("Write JSON to a file instead of stdout", "将 JSON 写入文件而不是标准输出"),
                    )),
                "Example:\n  morphz trajectory export --context-id=context-default --output=trajectory.json",
            ),
            output_examples(
                locale,
                Command::new("verify")
                    .about(locale.text(
                        "Validate an untrusted Agent Trajectory Bundle",
                        "校验不可信的智能体执行轨迹包",
                    ))
                    .arg(prompt_arg("FILE", 1, Some(1)).help(locale.text(
                        "Bundle JSON file",
                        "轨迹包 JSON 文件",
                    ))),
                "Example:\n  morphz trajectory verify trajectory.json",
            ),
            output_examples(
                locale,
                Command::new("episode")
                    .about(locale.text(
                        "Derive a permission-checked training Episode",
                        "派生经过权限校验的训练片段",
                    ))
                    .arg(prompt_arg("FILE", 1, Some(1)).help(locale.text(
                        "AT-Training Bundle JSON file",
                        "AT-Training 轨迹包 JSON 文件",
                    )))
                    .arg(local_value_arg(
                        "output",
                        "output",
                        "FILE",
                        locale.text("Write Episode JSON to a file", "将训练片段 JSON 写入文件"),
                    )),
                "Example:\n  morphz trajectory episode trajectory.json --output=episode.json",
            ),
        ])
}

fn harness_command(locale: Locale) -> Command {
    Command::new("harness")
        .about(locale.text(
            "Install and inspect versioned Harness packages",
            "安装和查看版本化领域程序包",
        ))
        .subcommands([
            output_examples(
                locale,
                Command::new("check")
                    .about(locale.text(
                        "Check a Harness offline without installing or executing it",
                        "离线校验领域程序包，不安装、不执行",
                    ))
                    .arg(prompt_arg("PACKAGE", 1, Some(1)).help(
                        locale.text("Path to a .hns file or directory", ".hns 文件或目录路径"),
                    ))
                    .arg(local_value_arg(
                        "tool-schema",
                        "tool-schema",
                        "FILE",
                        locale.text(
                            "JSON object mapping tool names to input schemas",
                            "工具名到输入 JSON Schema 的映射文件",
                        ),
                    )),
                "Example:\n  morphz harness check ./script-studio.hns --format=json",
            ),
            output_examples(
                locale,
                Command::new("format")
                    .about(locale.text(
                        "Format one Yao/Harness source; prints without writing by default",
                        "格式化单个 Yao 文件或领域程序包文件；默认只输出、不写入",
                    ))
                    .arg(prompt_arg("FILE", 1, Some(1)).help(
                        locale.text("One .hns or .yao source file", "一个 .hns 或 .yao 源文件"),
                    ))
                    .arg(local_switch_arg(
                        "write",
                        "write",
                        locale.text("Atomically replace the selected file", "原子写回选中的文件"),
                    ))
                    .arg(local_switch_arg(
                        "check",
                        "check",
                        locale.text(
                            "Fail if the source needs formatting",
                            "文件需要格式化时返回失败",
                        ),
                    )),
                "Example:\n  morphz harness format ./script-studio.hns --check",
            ),
            output_examples(
                locale,
                Command::new("list").about(locale.text(
                    "List installed Harness versions",
                    "列出已安装的领域程序包版本",
                )),
                "Example:\n  morphz harness list --format=json",
            ),
            output_examples(
                locale,
                Command::new("show")
                    .about(locale.text(
                        "Show one exact installed Harness version",
                        "显示一个已安装领域程序包的精确版本",
                    ))
                    .arg(
                        prompt_arg("ID@VERSION", 1, Some(1))
                            .help(locale.text("Exact Harness identity", "领域程序包精确标识")),
                    ),
                "Example:\n  morphz harness show coding@1.0.0",
            ),
            output_examples(
                locale,
                Command::new("install")
                    .about(locale.text(
                        "Validate and install a .hns file or directory",
                        "校验并安装 .hns 文件或目录",
                    ))
                    .arg(
                        prompt_arg("PACKAGE", 1, Some(1))
                            .help(locale.text("Path to a .hns package", ".hns 包路径")),
                    )
                    .arg(local_value_arg(
                        "server-url", "server-url", "URL", locale.text(
                            "Install into the running Runtime without restarting it",
                            "热安装到正在运行的 Runtime，不重启服务",
                        ),
                    ))
                    .arg(local_value_arg(
                        "token-env", "token-env", "NAME", locale.text(
                            "Operator credential environment variable (default MORPHZ_DASHBOARD_TOKEN)",
                            "管理员凭据环境变量（默认 MORPHZ_DASHBOARD_TOKEN）",
                        ),
                    ).requires("server-url")),
                "Examples:\n  morphz harness install ./coding.hns\n  morphz harness install ./coding.hns --server-url=http://127.0.0.1:8080",
            ),
        ])
        .after_help(locale.text(
            "Run `morphz harness <COMMAND> --help` for command-specific help.",
            "运行 `morphz harness <COMMAND> --help` 查看具体命令的帮助。",
        ))
}

fn objective_lifecycle_command(name: &'static str, about: &'static str, locale: Locale) -> Command {
    let about = if locale.is_chinese() {
        match name {
            "pause" => "暂停目标",
            "resume" => "继续目标",
            _ => "取消目标",
        }
    } else {
        about
    };
    output_examples(
        locale,
        Command::new(name)
            .about(about)
            .arg(local_value_arg(
                "reason",
                "reason",
                "TEXT",
                locale.text(
                    "Record an auditable lifecycle reason",
                    "记录可审计的生命周期原因",
                ),
            ))
            .arg(
                prompt_arg("ID [REASON]", 1, None)
                    .help(locale.text("Objective ID and optional reason", "目标标识和可选原因")),
            ),
        match name {
            "pause" => {
                "Example:\n  morphz objective pause objective_123 --reason='Waiting for input'"
            }
            "resume" => "Example:\n  morphz objective resume objective_123",
            _ => "Example:\n  morphz objective cancel objective_123 --reason='No longer needed'",
        },
    )
}

fn job_command(locale: Locale) -> Command {
    Command::new("job")
        .about(locale.text(
            "Inspect or cancel delegated Sub Agent jobs",
            "检查或取消子智能体委派",
        ))
        .arg(local_value_arg(
            "cursor",
            "cursor",
            "CURSOR",
            locale.text("Continue the preceding page", "继续读取上一页"),
        ))
        .arg(local_value_arg(
            "limit",
            "limit",
            "N",
            locale.text("Page size (1..200)", "每页条数（1..200）"),
        ))
        .subcommands([
            output_examples(
                locale,
                Command::new("list")
                    .about(locale.text("List delegated jobs", "列出子智能体委派"))
                    .arg(local_value_arg(
                        "cursor",
                        "cursor",
                        "CURSOR",
                        locale.text("Continue the preceding page", "继续读取上一页"),
                    ))
                    .arg(local_value_arg(
                        "limit",
                        "limit",
                        "N",
                        locale.text("Page size (1..200)", "每页条数（1..200）"),
                    )),
                "Example:\n  morphz job list --format=json",
            ),
            output_examples(
                locale,
                Command::new("cancel")
                    .about(locale.text(
                        "Cancel a delegated job and its descendants",
                        "取消子智能体委派及其后代",
                    ))
                    .arg(
                        prompt_arg("ID", 1, Some(1))
                            .help(locale.text("Delegation job ID", "委派标识")),
                    ),
                "Example:\n  morphz job cancel delegation_123",
            ),
        ])
        .after_help(locale.text(
            "Run `morphz job <COMMAND> --help` for command-specific help.",
            "运行 `morphz job <COMMAND> --help` 查看具体命令的帮助。",
        ))
}

fn config_command(locale: Locale) -> Command {
    Command::new("config")
        .about(locale.text(
            "Inspect resolved configuration and provenance",
            "检查解析后的配置及其来源",
        ))
        .subcommands([
            output_examples(
                locale,
                Command::new("show")
                    .about(locale.text("Print the resolved configuration", "输出解析后的配置")),
                "Example:\n  morphz config show",
            ),
            output_examples(
                locale,
                Command::new("check").about(locale.text(
                    "Validate all loaded configuration layers",
                    "验证所有已加载的配置层",
                )),
                "Example:\n  morphz config check",
            ),
            output_examples(
                locale,
                Command::new("path").about(locale.text(
                    "List loaded configuration files in precedence order",
                    "按优先级列出已加载的配置文件",
                )),
                "Example:\n  morphz config path",
            ),
            output_examples(
                locale,
                Command::new("explain").about(locale.text(
                    "Explain the source of every resolved value",
                    "说明每个解析值的来源",
                )),
                "Example:\n  morphz config explain --format=json",
            ),
        ])
        .after_help(locale.text(
            "Run `morphz config <COMMAND> --help` for command-specific help.",
            "运行 `morphz config <COMMAND> --help` 查看具体命令的帮助。",
        ))
}

fn storage_command(locale: Locale) -> Command {
    Command::new("storage")
        .subcommand_required(true)
        .arg_required_else_help(true)
        .about(locale.text(
            "Inspect and migrate Runtime storage authority",
            "检查并迁移运行时存储权威",
        ))
        .subcommand(
            Command::new("session-io-fence")
                .about(locale.text(
                    "Inspect or explicitly install the experimental Session IO writer fence",
                    "查看或显式安装实验性会话输入输出的写入保护",
                ))
                .arg(Arg::new("sqlite").long("sqlite").value_name("EXISTING_PATH").required_unless_present("postgres-url-env").conflicts_with("postgres-url-env").help("Existing SQLite database to inspect or explicitly fence"))
                .arg(Arg::new("postgres-url-env").long("postgres-url-env").value_name("ENV").help("Environment variable containing the dedicated PostgreSQL URL"))
                .arg(Arg::new("install").long("install").action(ArgAction::SetTrue).requires("acknowledge-write-block").help("Install permanent compatibility guards in one transaction"))
                .arg(Arg::new("acknowledge-write-block").long("acknowledge-write-block").action(ArgAction::SetTrue).requires("install").help("Acknowledge blocking incompatible writers and backup-only downgrade"))
                .after_help("Read-only inspection is the default. Installation blocks all incompatible writers, including already connected processes. Back up first. There is no in-place removal; downgrade by restoring the pre-IO backup."),
        )
        .after_help(locale.text(
            "Runtime startup never migrates legacy cognitive stores implicitly.",
            "运行时启动不会隐式迁移遗留认知存储。",
        ))
}

fn experiment_command(locale: Locale) -> Command {
    Command::new("experiment")
        .about(locale.text(
            "Inspect and verify explicitly gated experimental features",
            "检查并验证显式门控的实验功能",
        ))
        .subcommands([
            output_examples(
                locale,
                Command::new("list").about(locale.text(
                    "List compiled and enabled experimental features",
                    "列出实验功能的编译与启用状态",
                )),
                "Example:\n  morphz experiment list --format=json",
            ),
            output_examples(
                locale,
                Command::new("check")
                    .about(locale.text(
                        "Require one experiment to be compiled and enabled",
                        "确认一个实验功能已经编译并启用",
                    ))
                    .arg(prompt_arg("FEATURE", 1, Some(1)).help(locale.text(
                        "Experimental feature name",
                        "实验功能名称",
                    ))),
                "Example:\n  morphz experiment check cognitive-coordination --enable-experimental cognitive-coordination",
            ),
        ])
        .after_help(locale.text(
            "Experiments are disabled by default and carry no stability promise.",
            "实验功能默认关闭，不提供稳定性承诺。",
        ))
}

fn command_path(matches: &ArgMatches) -> Vec<String> {
    let mut path = Vec::new();
    let mut current = matches;
    while let Some((name, child)) = current.subcommand() {
        path.push(name.to_string());
        current = child;
    }
    path
}

fn matched_prompt(matches: &ArgMatches) -> Vec<String> {
    if let Some((_, child)) = matches.subcommand() {
        return matched_prompt(child);
    }
    matches
        .try_get_many::<String>("prompt")
        .ok()
        .flatten()
        .map(|values| values.cloned().collect())
        .unwrap_or_default()
}

fn matched_values(matches: &ArgMatches, name: &str) -> Option<Vec<String>> {
    if let Ok(Some(values)) = matches.try_get_many::<String>(name) {
        return Some(values.cloned().collect());
    }
    if let Ok(Some(values)) = matches.try_get_many::<usize>(name) {
        return Some(values.map(ToString::to_string).collect());
    }
    matches
        .subcommand()
        .and_then(|(_, child)| matched_values(child, name))
}

fn matched_switch(matches: &ArgMatches, name: &str) -> bool {
    if matches
        .try_get_one::<bool>(name)
        .ok()
        .flatten()
        .copied()
        .unwrap_or(false)
    {
        return true;
    }
    matches
        .subcommand()
        .is_some_and(|(_, child)| matched_switch(child, name))
}

fn nearest_command(typed: &str) -> Option<&'static str> {
    if !typed.is_ascii() || typed.len() < 3 {
        return None;
    }
    TOP_LEVEL_COMMANDS
        .iter()
        .copied()
        .filter(|candidate| *candidate != "help")
        .map(|candidate| (candidate, damerau_levenshtein(typed, candidate)))
        .filter(|(_, distance)| *distance == 1)
        .min_by_key(|(_, distance)| *distance)
        .map(|(candidate, _)| candidate)
}

fn looks_like_top_level_command_typo(
    command: &Command,
    suggestion: &str,
    raw: &[OsString],
) -> bool {
    let Some(second) = raw.get(1).and_then(|value| value.to_str()) else {
        return true;
    };
    if second.starts_with('-') {
        return true;
    }
    command
        .find_subcommand(suggestion)
        .is_some_and(|candidate| {
            candidate
                .get_subcommands()
                .any(|subcommand| subcommand.get_name() == second)
        })
}

fn damerau_levenshtein(left: &str, right: &str) -> usize {
    let left = left.as_bytes();
    let right = right.as_bytes();
    let mut table = vec![vec![0; right.len() + 1]; left.len() + 1];
    for (index, row) in table.iter_mut().enumerate() {
        row[0] = index;
    }
    for (index, cell) in table[0].iter_mut().enumerate() {
        *cell = index;
    }
    for i in 1..=left.len() {
        for j in 1..=right.len() {
            let cost = usize::from(left[i - 1] != right[j - 1]);
            table[i][j] = (table[i - 1][j] + 1)
                .min(table[i][j - 1] + 1)
                .min(table[i - 1][j - 1] + cost);
            if i > 1 && j > 1 && left[i - 1] == right[j - 2] && left[i - 2] == right[j - 1] {
                table[i][j] = table[i][j].min(table[i - 2][j - 2] + 1);
            }
        }
    }
    table[left.len()][right.len()]
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(args: &[&str]) -> Invocation {
        morphz_command_line_parser()
            .parse(args.iter().copied())
            .unwrap()
    }

    #[test]
    fn bare_text_is_a_root_agent_prompt() {
        let invocation = parse(&["帮我", "分析当前项目"]);
        assert!(invocation.command_path().is_empty());
        assert_eq!(invocation.prompt(), "帮我 分析当前项目");
    }

    #[test]
    fn command_words_inside_a_prompt_do_not_steal_the_route() {
        let invocation = parse(&["please", "review", "the", "session", "list"]);
        assert!(invocation.command_path().is_empty());
        assert_eq!(invocation.prompt(), "please review the session list");
    }

    #[test]
    fn ordinary_ascii_prompts_are_not_mistaken_for_help_typos() {
        let invocation = parse(&["hello", "world"]);
        assert!(invocation.command_path().is_empty());
        assert_eq!(invocation.prompt(), "hello world");
    }

    #[test]
    fn empty_invocation_opens_the_root_conversation() {
        let invocation = parse(&[]);
        assert!(invocation.command_path().is_empty());
        assert!(invocation.prompt_args().is_empty());
    }

    #[test]
    fn exact_command_names_select_the_structured_cli() {
        let invocation = parse(&["session", "list", "--format=json"]);
        assert_eq!(invocation.command_path(), ["session", "list"]);
        assert_eq!(
            invocation.option("format").unwrap().last_value(),
            Some("json")
        );
    }

    #[test]
    fn update_commands_preserve_the_explicit_safety_contract() {
        let latest = parse(&["update"]);
        assert_eq!(latest.command_path(), ["update"]);

        let exact = parse(&["update", "--to", "v0.2.0", "--allow-downgrade"]);
        assert_eq!(exact.command_path(), ["update"]);
        assert_eq!(
            exact.option("update-version").unwrap().last_value(),
            Some("v0.2.0")
        );
        assert!(exact.has_option("allow-downgrade"));

        let status = parse(&["update", "status"]);
        assert_eq!(status.command_path(), ["update", "status"]);
        let rollback = parse(&["update", "rollback"]);
        assert_eq!(rollback.command_path(), ["update", "rollback"]);

        let chinese = morphz_command_line_parser_for(Locale::SimplifiedChinese)
            .parse(["--language", "zh-CN", "update", "--to", "0.2.0"])
            .unwrap();
        assert_eq!(chinese.command_path(), ["update"]);
        assert_eq!(
            chinese.option("update-version").unwrap().last_value(),
            Some("0.2.0")
        );
    }

    #[test]
    fn harness_install_can_target_a_running_runtime_without_changing_model_options() {
        let invocation = parse(&[
            "harness",
            "install",
            "./test.hns",
            "--server-url=http://127.0.0.1:8080",
            "--token-env=TEST_OPERATOR",
            "--format=json",
        ]);
        assert_eq!(invocation.command_path(), ["harness", "install"]);
        assert_eq!(
            invocation.option("server-url").unwrap().last_value(),
            Some("http://127.0.0.1:8080")
        );
        assert_eq!(
            invocation.option("token-env").unwrap().last_value(),
            Some("TEST_OPERATOR")
        );
        assert_eq!(invocation.prompt_args(), ["./test.hns"]);
        assert!(invocation.option("model").is_none());
    }

    #[test]
    fn edge_pair_and_run_keep_device_options_on_their_subcommands() {
        let pair = parse(&[
            "edge",
            "pair",
            "--server-url=https://morphz.example",
            "--pairing-code=pair-once",
            "--node-name=workstation",
        ]);
        assert_eq!(pair.command_path(), ["edge", "pair"]);
        assert_eq!(
            pair.option("server-url").unwrap().last_value(),
            Some("https://morphz.example")
        );
        let run = parse(&[
            "edge",
            "run",
            "--target-id=target-workstation",
            "--workers=4",
        ]);
        assert_eq!(run.command_path(), ["edge", "run"]);
        assert_eq!(
            run.option("target-id").unwrap().last_value(),
            Some("target-workstation")
        );
    }

    #[test]
    fn execution_plane_commands_keep_authority_and_pagination_options() {
        let pairing = parse(&["edge", "pairing-code", "--ttl=180"]);
        assert_eq!(pairing.command_path(), ["edge", "pairing-code"]);
        assert_eq!(pairing.option("ttl").unwrap().last_value(), Some("180"));

        let jobs = parse(&[
            "execution",
            "list",
            "--context-id=context-a",
            "--target-id=target-a",
            "--include-terminal",
            "--limit=50",
        ]);
        assert_eq!(jobs.command_path(), ["execution", "list"]);
        assert_eq!(
            jobs.option("context-id").unwrap().last_value(),
            Some("context-a")
        );
        assert!(jobs.option("include-terminal").is_some());

        let cancel = parse(&[
            "execution",
            "cancel",
            "job-a",
            "--revision=3",
            "--reason=user-request",
        ]);
        assert_eq!(cancel.command_path(), ["execution", "cancel"]);
        assert_eq!(cancel.prompt_args(), ["job-a"]);
        assert_eq!(cancel.option("revision").unwrap().last_value(), Some("3"));
    }

    #[test]
    fn trajectory_commands_preserve_scope_rights_and_input_file() {
        let export = parse(&[
            "trajectory",
            "export",
            "--context-id=context-a",
            "--objective-id=objective-a",
            "--trajectory-profile=AT-Training",
            "--max-events=250",
            "--include-user-content",
            "--allow-training",
            "--output=trajectory.json",
        ]);
        assert_eq!(export.command_path(), ["trajectory", "export"]);
        assert_eq!(
            export.option("context-id").unwrap().last_value(),
            Some("context-a")
        );
        assert_eq!(
            export.option("objective-id").unwrap().last_value(),
            Some("objective-a")
        );
        assert!(export.option("include-user-content").is_some());
        assert!(export.option("allow-training").is_some());
        assert_eq!(
            export.option("output").unwrap().last_value(),
            Some("trajectory.json")
        );

        let verify = parse(&["trajectory", "verify", "trajectory.json"]);
        assert_eq!(verify.command_path(), ["trajectory", "verify"]);
        assert_eq!(verify.prompt_args(), ["trajectory.json"]);

        let episode = parse(&[
            "trajectory",
            "episode",
            "trajectory.json",
            "--output=episode.json",
        ]);
        assert_eq!(episode.command_path(), ["trajectory", "episode"]);
        assert_eq!(episode.prompt_args(), ["trajectory.json"]);
    }

    #[test]
    fn experimental_features_use_an_explicit_repeatable_process_gate() {
        let invocation = parse(&[
            "experiment",
            "check",
            "cognitive-coordination",
            "--enable-experimental",
            "cognitive-coordination",
        ]);
        assert_eq!(invocation.command_path(), ["experiment", "check"]);
        assert_eq!(invocation.prompt_args(), ["cognitive-coordination"]);
        assert_eq!(
            invocation
                .option("enable-experimental")
                .unwrap()
                .occurrences(),
            [Some("cognitive-coordination".to_string())]
        );
    }

    #[test]
    fn retired_cognitive_store_migration_command_is_rejected() {
        assert!(morphz_command()
            .try_get_matches_from([
                "morphz",
                "storage",
                "migrate-cognitive-store",
                "--to",
                "context_db",
            ])
            .is_err());
    }

    #[test]
    fn provider_catalog_commands_preserve_object_ids_and_toml_paths() {
        for (args, expected_path, expected_prompt) in [
            (
                vec!["provider", "set", "direct", "provider.toml"],
                vec!["provider", "set"],
                vec!["direct", "provider.toml"],
            ),
            (
                vec!["provider", "account", "set", "account-a", "account.toml"],
                vec!["provider", "account", "set"],
                vec!["account-a", "account.toml"],
            ),
            (
                vec!["model", "route", "set", "route-alpha", "route.toml"],
                vec!["model", "route", "set"],
                vec!["route-alpha", "route.toml"],
            ),
        ] {
            let invocation = parse(&args);
            assert_eq!(invocation.command_path(), expected_path);
            assert_eq!(invocation.prompt_args(), expected_prompt);
        }
    }

    #[test]
    fn scheduler_thread_commands_share_one_revision_checked_control_contract() {
        let show = parse(&[
            "scheduler",
            "thread",
            "show",
            "thread-123",
            "--context=context-a",
        ]);
        assert_eq!(show.command_path(), ["scheduler", "thread", "show"]);
        assert_eq!(show.prompt_args(), ["thread-123"]);
        assert_eq!(
            show.option("context").unwrap().last_value(),
            Some("context-a")
        );

        for action in ["pause", "resume", "cancel"] {
            let invocation = parse(&[
                "scheduler",
                "thread",
                action,
                "thread-123",
                "--expected-revision=7",
                "--reason=operator-control",
            ]);
            assert_eq!(invocation.command_path(), ["scheduler", "thread", action]);
            assert_eq!(invocation.prompt_args(), ["thread-123"]);
            assert_eq!(
                invocation.option("expected-revision").unwrap().last_value(),
                Some("7")
            );
            assert_eq!(
                invocation.option("reason").unwrap().last_value(),
                Some("operator-control")
            );
        }

        let supersede = parse(&[
            "scheduler",
            "thread",
            "supersede",
            "thread-123",
            "Use the corrected API contract",
            "--expected-revision=7",
            "--reason=operator-correction",
        ]);
        assert_eq!(
            supersede.command_path(),
            ["scheduler", "thread", "supersede"]
        );
        assert_eq!(
            supersede.prompt_args(),
            ["thread-123", "Use the corrected API contract"]
        );
        assert_eq!(
            supersede.option("expected-revision").unwrap().last_value(),
            Some("7")
        );
        assert_eq!(
            supersede.option("reason").unwrap().last_value(),
            Some("operator-correction")
        );
    }

    #[test]
    fn double_dash_forces_command_words_to_be_prompt_text() {
        let invocation = parse(&["--", "session", "list"]);
        assert!(invocation.command_path().is_empty());
        assert_eq!(invocation.prompt(), "session list");
    }

    #[test]
    fn global_options_work_before_or_after_subcommands() {
        let before = parse(&["--context=context-a", "session", "list"]);
        let after = parse(&["session", "list", "--context=context-a"]);
        assert_eq!(
            before.option("context").unwrap().last_value(),
            Some("context-a")
        );
        assert_eq!(
            after.option("context").unwrap().last_value(),
            Some("context-a")
        );
    }

    #[test]
    fn prompt_tail_keeps_dash_prefixed_text() {
        let invocation = parse(&["exec", "--", "explain", "--not-a-morphz-option"]);
        assert_eq!(invocation.command_path(), ["exec"]);
        assert_eq!(invocation.prompt(), "explain --not-a-morphz-option");
    }

    #[test]
    fn repeated_configuration_overrides_are_preserved() {
        let invocation = parse(&["--set=a=1", "--set=b=2", "hello"]);
        assert_eq!(
            invocation.option("set").unwrap().occurrences(),
            [Some("a=1".to_string()), Some("b=2".to_string())]
        );
    }

    #[test]
    fn incompatible_terminal_modes_fail_during_parsing() {
        let error = morphz_command_line_parser()
            .parse(["--tui", "--plain"])
            .unwrap_err();
        assert_eq!(error.kind(), ErrorKind::ArgumentConflict);
        assert!(error.to_string().contains("--tui"));
        assert!(error.to_string().contains("--plain"));
    }

    #[test]
    fn invalid_enumerated_values_show_the_allowed_values() {
        let error = morphz_command_line_parser()
            .parse(["--theme=purple"])
            .unwrap_err();
        assert_eq!(error.kind(), ErrorKind::InvalidValue);
        let rendered = error.to_string();
        assert!(rendered.contains("purple"));
        assert!(rendered.contains("coral"));
    }

    #[test]
    fn top_level_command_typos_receive_a_suggestion() {
        let error = morphz_command_line_parser()
            .parse(["sessoin", "list"])
            .unwrap_err();
        assert_eq!(error.kind(), ErrorKind::InvalidSubcommand);
        assert!(error.to_string().contains("session"));
    }

    #[test]
    fn nested_command_typos_receive_claps_suggestion() {
        let error = morphz_command_line_parser()
            .parse(["session", "lits"])
            .unwrap_err();
        assert_eq!(error.kind(), ErrorKind::InvalidSubcommand);
        assert!(error.to_string().contains("list"));
    }

    #[test]
    fn every_registered_command_has_contextual_help() {
        for path in [
            &["exec"][..],
            &["session", "list"],
            &["session", "create"],
            &["objective", "create"],
            &["config", "explain"],
            &["completion"],
        ] {
            let mut args = path.to_vec();
            args.push("--help");
            let error = morphz_command_line_parser().parse(args).unwrap_err();
            assert_eq!(error.kind(), ErrorKind::DisplayHelp, "path={path:?}");
            let rendered = error.to_string();
            assert!(rendered.contains("Usage:"), "path={path:?}\n{rendered}");
            assert!(rendered.contains("Example"), "path={path:?}\n{rendered}");
        }
    }

    #[test]
    fn the_complete_command_tree_renders_help_without_runtime_work() {
        fn collect_paths(command: &Command, prefix: &[String], output: &mut Vec<Vec<String>>) {
            for child in command.get_subcommands() {
                let mut path = prefix.to_vec();
                path.push(child.get_name().to_string());
                output.push(path.clone());
                collect_paths(child, &path, output);
            }
        }

        let command = morphz_command();
        let mut paths = Vec::new();
        collect_paths(&command, &[], &mut paths);
        assert!(
            paths.len() >= 40,
            "command tree unexpectedly shrank: {paths:?}"
        );

        for path in paths {
            let mut args = path.clone();
            args.push("--help".to_string());
            let error = morphz_command_line_parser().parse(args).unwrap_err();
            assert_eq!(error.kind(), ErrorKind::DisplayHelp, "path={path:?}");
            let rendered = error.to_string();
            assert!(rendered.contains("Usage:"), "path={path:?}\n{rendered}");
            assert!(
                rendered
                    .lines()
                    .next()
                    .is_some_and(|line| !line.trim().is_empty()),
                "path={path:?}\n{rendered}"
            );
        }
    }

    #[test]
    fn objective_commands_preserve_free_form_goals_and_reasons() {
        let create = parse(&[
            "objective",
            "create",
            "--token-budget=256000",
            "实现",
            "一个",
            "新闻系统",
        ]);
        assert_eq!(create.command_path(), ["objective", "create"]);
        assert_eq!(create.prompt(), "实现 一个 新闻系统");

        let harness = parse(&[
            "objective",
            "create",
            "--harness=coding@1.0.0",
            "修复",
            "工作区",
        ]);
        assert_eq!(
            harness.option("harness").unwrap().last_value(),
            Some("coding@1.0.0")
        );
        assert_eq!(harness.prompt(), "修复 工作区");

        let pause = parse(&[
            "objective",
            "pause",
            "objective-1",
            "--reason=等待用户确认范围",
        ]);
        assert_eq!(pause.command_path(), ["objective", "pause"]);
        assert_eq!(pause.prompt(), "objective-1");
        assert_eq!(
            pause.option("reason").unwrap().last_value(),
            Some("等待用户确认范围")
        );
    }

    #[test]
    fn ordinary_prompt_accepts_an_optional_exact_evaluation_harness() {
        let invocation = parse(&["--harness=coding@1.0.0", "修复", "当前", "工作区"]);
        assert!(invocation.command_path().is_empty());
        assert_eq!(
            invocation.option("harness").unwrap().last_value(),
            Some("coding@1.0.0")
        );
        assert_eq!(invocation.prompt(), "修复 当前 工作区");
    }

    #[test]
    fn harness_commands_use_conventional_exact_package_arguments() {
        let install = parse(&["harness", "install", "./coding.hns"]);
        assert_eq!(install.command_path(), ["harness", "install"]);
        assert_eq!(install.prompt_args(), ["./coding.hns"]);

        let show = parse(&["harness", "show", "coding@1.0.0"]);
        assert_eq!(show.command_path(), ["harness", "show"]);
        assert_eq!(show.prompt_args(), ["coding@1.0.0"]);

        let list = parse(&["harness", "list", "--format=json"]);
        assert_eq!(list.command_path(), ["harness", "list"]);
        assert_eq!(list.option("format").unwrap().last_value(), Some("json"));
        let check = parse(&["harness", "check", "./test.hns", "--tool-schema=tools.json"]);
        assert_eq!(check.command_path(), ["harness", "check"]);
        assert_eq!(
            check.option("tool-schema").unwrap().last_value(),
            Some("tools.json")
        );
        let format = parse(&["harness", "format", "./test.yao", "--check"]);
        assert_eq!(format.command_path(), ["harness", "format"]);
        assert!(format.has_option("check"));
    }

    #[test]
    fn serve_accepts_one_coordination_mesh_source() {
        let invocation = parse(&[
            "serve",
            "--coordination-mesh=static:http://10.0.0.11:18804,http://10.0.0.12:18804",
        ]);
        assert_eq!(invocation.command_path(), ["serve"]);
        assert_eq!(
            invocation.option("coordination-mesh").unwrap().last_value(),
            Some("static:http://10.0.0.11:18804,http://10.0.0.12:18804")
        );
    }

    #[test]
    fn help_is_generated_before_runtime_initialization() {
        let error = morphz_command_line_parser().parse(["--help"]).unwrap_err();
        assert_eq!(error.kind(), ErrorKind::DisplayHelp);
        let rendered = error.to_string();
        assert!(rendered.contains("Text entered without a subcommand"));
        assert!(rendered.contains("session"));
        assert!(rendered.contains("objective"));
    }

    #[test]
    fn help_subcommand_renders_the_requested_command() {
        let error = morphz_command_line_parser()
            .parse(["help", "session", "create"])
            .unwrap_err();
        assert_eq!(error.kind(), ErrorKind::DisplayHelp);
        let rendered = error.to_string();
        assert!(rendered.contains("Usage: morphz session create"));
        assert!(rendered.contains("--independent"));
    }

    #[test]
    fn language_option_selects_one_localized_help_catalog() {
        let invocation = morphz_command_line_parser()
            .parse(["--language=zh-CN", "hello"])
            .unwrap();
        assert_eq!(
            invocation.option("language").unwrap().last_value(),
            Some("zh-CN")
        );

        let error = morphz_command_line_parser_for(Locale::SimplifiedChinese)
            .parse(["--help"])
            .unwrap_err();
        let rendered = error.to_string();
        assert!(rendered.contains("S 表达式认知机"));
        assert!(rendered.contains("非确定性语义处理器"));
        assert!(rendered.contains("用法："));
        assert!(rendered.contains("用户界面语言"));
        assert!(!rendered.contains("S-Expression Cognitive Machine runtime"));
        assert!(!rendered.contains("Usage:"));
    }

    #[test]
    fn morphz_command_debug_asserts_pass_in_all_locales() {
        morphz_command_for(Locale::English).debug_assert();
        morphz_command_for(Locale::SimplifiedChinese).debug_assert();
    }

    #[test]
    fn morphz_edge_exposes_every_standalone_edge_command_and_option() {
        let standalone = crate::edge_command_schema::standalone_edge_command();
        let morphz = morphz_command_for(Locale::English);
        let sub_edge = morphz
            .find_subcommand("edge")
            .expect("morphz must have an edge subcommand");

        let morphz_root_arg_ids: std::collections::BTreeSet<&str> = morphz
            .get_arguments()
            .map(|arg| arg.get_id().as_str())
            .collect();
        for global_id in ["profile", "cwd", "log-level", "format", "config-file"] {
            assert!(
                morphz_root_arg_ids.contains(global_id),
                "missing global arg '{global_id}' on morphz root"
            );
        }

        fn assert_subcommand_parity(expected: &Command, actual: &Command, path: &str) {
            let actual_arg_ids: std::collections::BTreeSet<&str> = actual
                .get_arguments()
                .map(|arg| arg.get_id().as_str())
                .collect();
            for arg in expected.get_arguments() {
                let id = arg.get_id().as_str();
                if matches!(
                    id,
                    "help" | "version" | "config" | "profile" | "cwd" | "log-level" | "format"
                ) {
                    continue;
                }
                assert!(
                    actual_arg_ids.contains(id),
                    "missing arg '{id}' on morphz {path}"
                );
            }
            for child in expected.get_subcommands() {
                let child_name = child.get_name();
                let actual_child = actual.find_subcommand(child_name).unwrap_or_else(|| {
                    panic!("missing subcommand '{child_name}' under morphz {path}")
                });
                assert_subcommand_parity(child, actual_child, &format!("{path} {child_name}"));
            }
        }

        assert_subcommand_parity(&standalone, sub_edge, "edge");
        assert!(sub_edge.find_subcommand("pairing-code").is_some());
        assert!(sub_edge.find_subcommand("nodes").is_some());
        assert!(sub_edge.find_subcommand("revoke").is_some());

        let (inv_run, matches_run) = morphz_command_line_parser()
            .parse_with_matches([
                "edge",
                "--credential-file",
                "/tmp/c.json",
                "--workspace",
                "/tmp/w",
                "--lock-workspace",
                "run",
                "--owner",
                "desktop",
                "--target-name",
                "Desk",
                "--workers",
                "3",
            ])
            .unwrap();
        assert_eq!(inv_run.command_path(), ["edge", "run"]);
        assert_eq!(inv_run.option("workers").unwrap().last_value(), Some("3"));
        let edge_matches = matches_run.subcommand_matches("edge").unwrap();
        assert_eq!(
            edge_matches
                .get_one::<String>("workspace")
                .map(String::as_str),
            Some("/tmp/w")
        );
        assert!(edge_matches.get_flag("lock-workspace"));

        let (inv_lock, _) = morphz_command_line_parser()
            .parse_with_matches([
                "edge",
                "--credential-file",
                "/tmp/c.json",
                "lock-status",
                "--json",
            ])
            .unwrap();
        assert_eq!(inv_lock.command_path(), ["edge", "lock-status"]);

        let (inv_leases, matches_leases) = morphz_command_line_parser()
            .parse_with_matches([
                "edge",
                "--config",
                "/tmp/a.toml",
                "local-leases",
                "--format=json",
            ])
            .unwrap();
        assert_eq!(inv_leases.command_path(), ["edge", "local-leases"]);
        assert_eq!(
            matches_leases
                .get_one::<String>("config-file")
                .map(String::as_str),
            Some("/tmp/a.toml")
        );
        assert_eq!(
            matches_leases
                .get_one::<String>("format")
                .map(String::as_str),
            Some("json")
        );

        let (inv_svc, _) = morphz_command_line_parser()
            .parse_with_matches([
                "edge",
                "service",
                "install",
                "--receipt-file",
                "/tmp/r.json",
            ])
            .unwrap();
        assert_eq!(inv_svc.command_path(), ["edge", "service", "install"]);

        let (inv_pair_code, _) = morphz_command_line_parser()
            .parse_with_matches(["edge", "pairing-code", "--ttl=180"])
            .unwrap();
        assert_eq!(inv_pair_code.command_path(), ["edge", "pairing-code"]);
    }
}
