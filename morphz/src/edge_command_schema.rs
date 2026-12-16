//! Shared Clap definitions; the CLI reference generator needs no Runtime dependencies.

use crate::i18n::Locale;
use clap::{Arg, ArgAction, Command};

pub fn edge_shared_global_args(locale: Locale) -> Vec<Arg> {
    vec![
        Arg::new("workspace")
            .long("workspace")
            .value_name("PATH")
            .global(true)
            .help(locale.text("Override the advertised and sandboxed workspace root", "覆盖执行节点公布并用于沙箱限制的工作区根目录")),
        Arg::new("credential-file")
            .long("credential-file")
            .value_name("PATH")
            .global(true)
            .help(locale.text("Override the Edge device credential file", "覆盖执行节点的设备凭据文件")),
        Arg::new("lock-workspace")
            .long("lock-workspace")
            .action(ArgAction::SetTrue)
            .global(true)
            .help(locale.text("Lock this Edge Node strictly inside its workspace regardless of Dashboard permission mode (or set MORPHZ_EDGE_LOCK_WORKSPACE=1)", "将执行节点限制在工作区内，不受控制台权限模式影响（也可设置 MORPHZ_EDGE_LOCK_WORKSPACE=1）")),
        Arg::new("no-auto-update")
            .long("no-auto-update")
            .action(ArgAction::SetTrue)
            .global(true)
            .help(locale.text("Disable background idle automatic updates for morphz-edge (or set MORPHZ_EDGE_AUTO_UPDATE=0)", "关闭 morphz-edge 的空闲自动更新（也可设置 MORPHZ_EDGE_AUTO_UPDATE=0）")),
    ]
}

pub fn edge_execution_subcommands(locale: Locale) -> Vec<Command> {
    let mut commands = vec![
        Command::new("bootstrap")
            .about(locale.text(
                "Pair and prepare this computer for user-level background service installation",
                "配对此计算机，并准备安装用户级后台服务",
            ))
            .arg(
                Arg::new("server-url")
                    .long("server-url")
                    .value_name("URL")
                    .required(true)
                    .help(locale.text("Morphz Edge gateway base URL", "Morphz 执行节点网关地址")),
            )
            .arg(
                Arg::new("pairing-code")
                    .long("pairing-code")
                    .value_name("CODE")
                    .required(true)
                    .help(locale.text(
                        "Short-lived one-time pairing code",
                        "短期有效的一次性配对码",
                    )),
            )
            .arg(
                Arg::new("node-name")
                    .long("node-name")
                    .value_name("NAME")
                    .help(locale.text("Human-readable Edge Node name", "执行节点的显示名称")),
            )
            .arg(
                Arg::new("target-name")
                    .long("target-name")
                    .value_name("NAME")
                    .help(locale.text(
                        "Published Execution Target display name",
                        "执行节点发布的显示名称",
                    )),
            )
            .arg(
                Arg::new("workers")
                    .long("workers")
                    .value_name("COUNT")
                    .value_parser(clap::value_parser!(usize))
                    .help(locale.text("Concurrent local worker count", "本机并行工作线程数")),
            )
            .arg(
                Arg::new("receipt-file")
                    .long("receipt-file")
                    .value_name("PATH")
                    .help(locale.text(
                        "Path to write the Edge bootstrap receipt",
                        "执行节点初始化回执的保存路径",
                    )),
            )
            .arg(
                Arg::new("full-access")
                    .long("full-access")
                    .action(ArgAction::SetTrue)
                    .help(locale.text(
                        "Explicitly allow execution outside the workspace sandbox",
                        "明确允许在工作区沙箱外执行",
                    )),
            )
            .arg(
                Arg::new("re-pair")
                    .long("re-pair")
                    .action(ArgAction::SetTrue)
                    .help(locale.text(
                        "Replace existing local Edge credentials and bootstrap receipt",
                        "替换本机已有的执行节点凭据和初始化回执",
                    )),
            )
            .arg(
                Arg::new("json")
                    .long("json")
                    .action(ArgAction::SetTrue)
                    .help(locale.text("Print JSON output", "输出 JSON")),
            ),
        Command::new("pair")
            .about(locale.text(
                "Pair this execution node with a Morphz Server",
                "将此执行节点与 Morphz 服务端配对",
            ))
            .arg(
                Arg::new("server-url")
                    .long("server-url")
                    .value_name("URL")
                    .required(true)
                    .help(locale.text("Morphz Edge gateway base URL", "Morphz 执行节点网关地址")),
            )
            .arg(
                Arg::new("pairing-code")
                    .long("pairing-code")
                    .value_name("CODE")
                    .required(true)
                    .help(locale.text(
                        "Short-lived one-time pairing code",
                        "短期有效的一次性配对码",
                    )),
            )
            .arg(
                Arg::new("node-id")
                    .long("node-id")
                    .value_name("ID")
                    .help(locale.text("Optional stable Edge Node ID", "可选的执行节点稳定 ID")),
            )
            .arg(
                Arg::new("node-name")
                    .long("node-name")
                    .value_name("NAME")
                    .help(locale.text("Human-readable Edge Node name", "执行节点的显示名称")),
            )
            .arg(
                Arg::new("force")
                    .long("force")
                    .action(ArgAction::SetTrue)
                    .help(locale.text(
                        "Overwrite existing local Edge credentials if present",
                        "覆盖本机已有的执行节点凭据",
                    )),
            ),
        Command::new("run")
            .about(locale.text(
                "Run the outbound Execution Target worker",
                "运行主动连接服务端的执行节点",
            ))
            .arg(
                Arg::new("target-id")
                    .long("target-id")
                    .value_name("ID")
                    .help(locale.text("Published Execution Target ID", "执行节点发布的 ID")),
            )
            .arg(
                Arg::new("target-name")
                    .long("target-name")
                    .value_name("NAME")
                    .help(locale.text(
                        "Published Execution Target display name",
                        "执行节点发布的显示名称",
                    )),
            )
            .arg(
                Arg::new("workers")
                    .long("workers")
                    .value_name("COUNT")
                    .value_parser(clap::value_parser!(usize))
                    .help(locale.text("Concurrent local worker count", "本机并行工作线程数")),
            )
            .arg(
                Arg::new("owner")
                    .long("owner")
                    .value_name("OWNER")
                    .value_parser(["cli", "desktop", "service"])
                    .default_value("cli")
                    .help(locale.text("Runtime lock owner identity", "运行锁的持有者身份")),
            ),
        Command::new("service-run")
            .about(locale.text(
                "Run from a verified bootstrap receipt (for user-level service managers)",
                "从已验证的初始化回执启动，供用户级服务管理器调用",
            ))
            .hide(true)
            .arg(
                Arg::new("receipt-file")
                    .long("receipt-file")
                    .value_name("PATH")
                    .help("Path to the Edge bootstrap receipt"),
            ),
        Command::new("status").about(locale.text(
            "Show the paired Edge Node identity",
            "显示已配对执行节点的身份",
        )),
        Command::new("lock-status")
            .about(locale.text(
                "Inspect the local Edge Node runtime lock",
                "查看本机执行节点的运行锁",
            ))
            .arg(
                Arg::new("json")
                    .long("json")
                    .action(ArgAction::SetTrue)
                    .help(locale.text("Print JSON output", "输出 JSON")),
            ),
        Command::new("rotate-key").about(locale.text(
            "Rotate the Edge device identity key",
            "轮换执行节点的设备身份密钥",
        )),
        Command::new("local-leases")
            .about(locale.text(
                "List Provider-local capability leases",
                "列出模型服务商的本地能力租约",
            ))
            .arg(
                Arg::new("json")
                    .long("json")
                    .action(ArgAction::SetTrue)
                    .help(locale.text("Print JSON output", "输出 JSON")),
            ),
        Command::new("verify-credentials")
            .about(locale.text(
                "Verify local Edge Node credentials against the cloud gateway",
                "在云端网关验证本机执行节点凭据",
            ))
            .arg(
                Arg::new("expected-server-url")
                    .long("expected-server-url")
                    .value_name("URL")
                    .help(locale.text(
                        "Expected Edge gateway URL to validate against",
                        "要验证的执行节点网关地址",
                    )),
            )
            .arg(
                Arg::new("migrate-url")
                    .long("migrate-url")
                    .action(ArgAction::SetTrue)
                    .help(locale.text(
                        "Automatically migrate legacy cloud.morphz.ai URLs to morphz.cloud",
                        "自动把旧版 cloud.morphz.ai 地址迁移到 morphz.cloud",
                    )),
            )
            .arg(
                Arg::new("json")
                    .long("json")
                    .action(ArgAction::SetTrue)
                    .help(locale.text("Print JSON output", "输出 JSON")),
            ),
        Command::new("service")
            .about(locale.text(
                "Manage the user-level morphz-edge background service",
                "管理用户级 morphz-edge 后台服务",
            ))
            .subcommand_required(true)
            .subcommand(
                Command::new("init-receipt")
                    .about(locale.text(
                        "Create or update a bootstrap receipt from existing credentials",
                        "从现有凭据创建或更新初始化回执",
                    ))
                    .arg(
                        Arg::new("receipt-file")
                            .long("receipt-file")
                            .value_name("PATH")
                            .help(locale.text(
                                "Path to write the Edge bootstrap receipt",
                                "执行节点初始化回执的保存路径",
                            )),
                    )
                    .arg(
                        Arg::new("target-name")
                            .long("target-name")
                            .value_name("NAME")
                            .help(locale.text(
                                "Published Execution Target display name",
                                "执行节点发布的显示名称",
                            )),
                    )
                    .arg(
                        Arg::new("workers")
                            .long("workers")
                            .value_name("COUNT")
                            .value_parser(clap::value_parser!(usize))
                            .help(
                                locale.text("Concurrent local worker count", "本机并行工作线程数"),
                            ),
                    )
                    .arg(
                        Arg::new("full-access")
                            .long("full-access")
                            .action(ArgAction::SetTrue)
                            .help(locale.text(
                                "Explicitly allow execution outside the workspace sandbox",
                                "明确允许在工作区沙箱外执行",
                            )),
                    ),
            )
            .subcommand(
                Command::new("install")
                    .about(locale.text(
                        "Install and start the background service",
                        "安装并启动后台服务",
                    ))
                    .arg(
                        Arg::new("receipt-file")
                            .long("receipt-file")
                            .value_name("PATH")
                            .help("Path to the Edge bootstrap receipt"),
                    ),
            )
            .subcommand(
                Command::new("start")
                    .about(locale.text("Start the background service", "启动后台服务")),
            )
            .subcommand(
                Command::new("stop")
                    .about(locale.text("Stop the background service", "停止后台服务")),
            )
            .subcommand(
                Command::new("restart")
                    .about(locale.text("Restart the background service", "重启后台服务")),
            )
            .subcommand(
                Command::new("status")
                    .about(locale.text(
                        "Show background service and node runtime status",
                        "显示后台服务和执行节点的运行状态",
                    ))
                    .arg(
                        Arg::new("online")
                            .long("online")
                            .action(ArgAction::SetTrue)
                            .help(locale.text(
                                "Check live connectivity against the cloud gateway",
                                "现场验证云端网关连通性",
                            )),
                    )
                    .arg(
                        Arg::new("json")
                            .long("json")
                            .action(ArgAction::SetTrue)
                            .help(locale.text("Print JSON output", "输出 JSON")),
                    ),
            )
            .subcommand(Command::new("uninstall").about(locale.text(
                "Stop and remove the background service definition",
                "停止后台服务并删除其定义",
            ))),
        Command::new("revoke-local-lease")
            .about(locale.text(
                "Revoke one Provider-local capability lease",
                "撤销一份模型服务商的本地能力租约",
            ))
            .arg(
                Arg::new("lease-id")
                    .value_name("LEASE_ID")
                    .required(true)
                    .help(locale.text(
                        "Provider-local capability lease ID",
                        "模型服务商的本地能力租约 ID",
                    )),
            ),
        Command::new("update")
            .about(locale.text(
                "Check for and install signed morphz-edge updates",
                "检查并安装经过签名的 morphz-edge 更新",
            ))
            .arg(
                Arg::new("server-url")
                    .long("server-url")
                    .value_name("URL")
                    .help(locale.text(
                        "Morphz Edge gateway base URL (defaults to saved credentials)",
                        "执行节点网关地址（默认读取已保存的凭据）",
                    )),
            )
            .arg(
                Arg::new("check")
                    .long("check")
                    .action(ArgAction::SetTrue)
                    .help(locale.text(
                        "Only check whether a newer binary is available",
                        "只检查是否有更新，不修改文件",
                    )),
            )
            .arg(
                Arg::new("json")
                    .long("json")
                    .action(ArgAction::SetTrue)
                    .help(locale.text("Print JSON output", "输出 JSON")),
            ),
    ];
    #[cfg(target_os = "macos")]
    commands.push(
        Command::new("browser")
            .about(locale.text(
                "Pair an installed Morphz extension on this Mac",
                "配对此 Mac 上已安装的 Morphz 浏览器扩展",
            ))
            .subcommand_required(true)
            .subcommand(Command::new("pair").about(locale.text(
                "Install the per-user host and issue a ten-minute pairing code",
                "安装本机浏览器宿主并生成十分钟配对码",
            )))
            .subcommand(Command::new("status").about(locale.text(
                "Show the selected browser profile and connection state",
                "显示当前选择的浏览器配置与连接状态",
            )))
            .subcommand(
                Command::new("select")
                    .about(locale.text("Select a paired profile", "选择已配对的浏览器配置"))
                    .arg(
                        Arg::new("id")
                            .required(true)
                            .help(locale.text("Profile ID", "配置 ID")),
                    ),
            )
            .subcommand(
                Command::new("forget")
                    .about(locale.text("Revoke a browser profile", "取消已配对的浏览器配置"))
                    .arg(
                        Arg::new("id")
                            .required(true)
                            .help(locale.text("Profile ID", "配置 ID")),
                    ),
            ),
    );
    commands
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
        .args(edge_shared_global_args(Locale::English))
        .subcommands(edge_execution_subcommands(Locale::English))
}
