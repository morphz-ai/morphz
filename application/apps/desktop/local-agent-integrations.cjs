const { execFileSync: defaultExecFileSync } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} = require("node:fs");
const { homedir } = require("node:os");
const { delimiter, dirname, isAbsolute, join, resolve } = require("node:path");

function buildEnrichedEnv(homeDir, baseEnv = process.env) {
  const extraDirs = [
    join(homeDir, ".local", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    join(homeDir, ".npm-global", "bin"),
    join(homeDir, ".volta", "bin"),
  ];
  const existing = (baseEnv.PATH || "").split(delimiter).filter(Boolean);
  const merged = [...new Set([...existing, ...extraDirs])];
  return {
    ...baseEnv,
    PATH: merged.join(delimiter),
  };
}

function findExecutable(name, enrichedEnv) {
  const dirs = (enrichedEnv.PATH || "").split(delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function formatDisplayPath(targetPath, homeDir) {
  if (targetPath === homeDir) return "~";
  if (targetPath.startsWith(homeDir + "/") || targetPath.startsWith(homeDir + "\\")) {
    return "~" + targetPath.slice(homeDir.length);
  }
  return targetPath;
}

function safeTokenPrefix(rawToken) {
  if (typeof rawToken !== "string" || !rawToken.startsWith("mz_")) return null;
  // Never expose full secret; store matches the first 14 chars as token_prefix.
  return rawToken.slice(0, 14);
}

function tokenPrefixMatches(expectedPrefix, actualPrefix) {
  if (typeof expectedPrefix !== "string" || typeof actualPrefix !== "string") {
    return false;
  }
  return (
    expectedPrefix === actualPrefix ||
    (actualPrefix.length >= 11 && expectedPrefix.startsWith(actualPrefix)) ||
    (expectedPrefix.length >= 11 && actualPrefix.startsWith(expectedPrefix))
  );
}

function writeFileAtomic(filePath, content) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${randomUUID()}.tmp`;
  writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600, flag: "wx" });
  renameSync(tmp, filePath);
}

function readJsonObject(filePath) {
  if (!existsSync(filePath)) return {};
  const raw = readFileSync(filePath, "utf8").trim();
  if (!raw) return {};
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`配置文件格式不是有效的 JSON 对象：${filePath}`);
  }
  return parsed;
}

function readJsonMcpToken(filePath) {
  try {
    const obj = readJsonObject(filePath);
    const raw = obj.mcpServers?.morphz?.env?.MORPHZ_TOKEN;
    return typeof raw === "string" && raw.trim() ? raw.trim() : null;
  } catch {
    return null;
  }
}

function inspectJsonMcp(filePath) {
  try {
    const obj = readJsonObject(filePath);
    const entry = obj.mcpServers?.morphz;
    if (!entry || typeof entry !== "object") {
      return { configured: false, configuredTokenPrefix: null };
    }
    return {
      configured: true,
      configuredTokenPrefix: safeTokenPrefix(entry.env?.MORPHZ_TOKEN),
    };
  } catch {
    return { configured: false, configuredTokenPrefix: null };
  }
}

function mergeJsonMcp(filePath, serverEntry) {
  const obj = readJsonObject(filePath);
  const next = {
    ...obj,
    mcpServers: {
      ...(obj.mcpServers && typeof obj.mcpServers === "object"
        ? obj.mcpServers
        : {}),
      morphz: serverEntry,
    },
  };
  writeFileAtomic(filePath, `${JSON.stringify(next, null, 2)}\n`);
}

function removeJsonMcp(filePath) {
  if (!existsSync(filePath)) return false;
  const obj = readJsonObject(filePath);
  if (!obj.mcpServers || typeof obj.mcpServers !== "object" || !obj.mcpServers.morphz) {
    return false;
  }
  const nextServers = { ...obj.mcpServers };
  delete nextServers.morphz;
  const next = { ...obj, mcpServers: nextServers };
  writeFileAtomic(filePath, `${JSON.stringify(next, null, 2)}\n`);
  return true;
}

function parseCodexTomlMcp(filePath) {
  if (!existsSync(filePath)) {
    return { configured: false, rawToken: null };
  }
  try {
    const text = readFileSync(filePath, "utf8");
    const lines = text.split(/\r?\n/);
    let section = "";
    let hasMorphz = false;
    let rawToken = null;
    for (const line of lines) {
      const trimmed = line.trim();
      const header = /^\[([^\]]+)\]$/.exec(trimmed);
      if (header) {
        section = header[1].trim();
        if (section === "mcp_servers.morphz" || section === "mcp_servers.morphz.env") {
          hasMorphz = true;
        }
        continue;
      }
      if (section === "mcp_servers.morphz" || section === "mcp_servers.morphz.env") {
        const kv = /^MORPHZ_TOKEN\s*=\s*["']([^"']+)["']/.exec(trimmed);
        if (kv && kv[1].trim()) {
          rawToken = kv[1].trim();
        }
      }
    }
    return { configured: hasMorphz, rawToken };
  } catch {
    return { configured: false, rawToken: null };
  }
}

function inspectCodexTomlMcp(filePath) {
  const parsed = parseCodexTomlMcp(filePath);
  return {
    configured: parsed.configured,
    configuredTokenPrefix: safeTokenPrefix(parsed.rawToken),
  };
}

function readCodexTomlToken(filePath) {
  return parseCodexTomlMcp(filePath).rawToken;
}

function removeCodexTomlSection(text) {
  const lines = text.split(/\r?\n/);
  const kept = [];
  let skipping = false;
  for (const line of lines) {
    const trimmed = line.trim();
    const header = /^\[([^\]]+)\]$/.exec(trimmed);
    if (header) {
      const sec = header[1].trim();
      skipping = sec === "mcp_servers.morphz" || sec.startsWith("mcp_servers.morphz.");
    }
    if (!skipping) kept.push(line);
  }
  return kept.join("\n").replace(/\n{3,}$/, "\n");
}

function upsertCodexTomlMcp(filePath, serverEntry) {
  const existing = existsSync(filePath) ? readFileSync(filePath, "utf8") : "";
  const cleaned = removeCodexTomlSection(existing).trimEnd();
  const tomlStr = (v) => JSON.stringify(String(v));
  const argsList = `[${serverEntry.args.map(tomlStr).join(", ")}]`;
  const envEntries = Object.entries(serverEntry.env || {}).map(
    ([k, v]) => `${k} = ${tomlStr(v)}`,
  );
  const block = [
    "[mcp_servers.morphz]",
    `command = ${tomlStr(serverEntry.command)}`,
    `args = ${argsList}`,
    "",
    "[mcp_servers.morphz.env]",
    ...envEntries,
    "",
  ].join("\n");
  const next = cleaned ? `${cleaned}\n\n${block}` : block;
  writeFileAtomic(filePath, next);
}

function resolveMorphzMcpLaunch({ appRoot, enrichedEnv, token, serverUrl }) {
  const morphzBin = resolve(appRoot, "bin", "morphz.mjs");
  const nodeBin = findExecutable("node", enrichedEnv);
  const env = {
    MORPHZ_TOKEN: token,
    ...(serverUrl ? { MORPHZ_URL: serverUrl } : {}),
  };
  if (nodeBin) {
    return { command: nodeBin, args: [morphzBin, "mcp"], env };
  }
  // Fallback only if no system `node` exists on PATH.
  return {
    command: process.execPath,
    args: [morphzBin, "mcp"],
    env: { ELECTRON_RUN_AS_NODE: "1", ...env },
  };
}

function createLocalAgentIntegrations(options = {}) {
  const homeDir = options.homeDir || homedir();
  const platform = options.platform || process.platform;
  const appRoot = options.appRoot || resolve(__dirname, "..", "..");
  const execFileSync = options.execFileSync || defaultExecFileSync;
  const baseEnv = options.env || process.env;
  const enrichedEnv = buildEnrichedEnv(homeDir, baseEnv);

  const claudeDesktopConfigPath =
    platform === "darwin"
      ? join(
          homeDir,
          "Library",
          "Application Support",
          "Claude",
          "claude_desktop_config.json",
        )
      : join(homeDir, ".config", "Claude", "claude_desktop_config.json");
  const antigravityPrimaryConfigPath = join(
    homeDir,
    ".gemini",
    "config",
    "mcp_config.json",
  );
  const antigravityLegacyConfigPath = join(
    homeDir,
    ".gemini",
    "antigravity",
    "mcp_config.json",
  );
  const antigravitySidecarDir = join(
    homeDir,
    ".gemini",
    "config",
    "sidecars",
    "morphz-bridge",
  );
  const antigravitySidecarScriptPath = join(antigravitySidecarDir, "bridge.mjs");
  const antigravitySidecarManifestPath = join(
    antigravitySidecarDir,
    "sidecar.json",
  );

  const toolSpecs = [
    {
      id: "codex",
      name: "Codex",
      kind: "agent",
      defaultRole: "开发",
      description: "代码开发智能体",
      configPath: join(homeDir, ".codex", "config.toml"),
      method: "cli",
      outboundDriver: "codex",
      detectOutbound: (bins) => ({
        supported: Boolean(bins.codex),
        note: bins.codex
          ? "可由 Morphz 主动调用，也可主动连入"
          : "未找到 codex 命令，暂仅支持对方连入",
      }),
      detectInstalled: (bins) =>
        Boolean(bins.codex) ||
        existsSync(join(homeDir, ".codex", "config.toml")) ||
        existsSync(join(homeDir, ".codex")),
      inspect: () => inspectCodexTomlMcp(join(homeDir, ".codex", "config.toml")),
      readToken: () => readCodexTomlToken(join(homeDir, ".codex", "config.toml")),
      connect: (bins, launch) => {
        if (bins.codex) {
          try {
            execFileSync(bins.codex, ["mcp", "remove", "morphz"], {
              env: enrichedEnv,
              stdio: "pipe",
              timeout: 10000,
            });
          } catch {
            // Ignore when `morphz` is not yet registered.
          }
          const envArgs = Object.entries(launch.env).flatMap(([k, v]) => [
            "--env",
            `${k}=${v}`,
          ]);
          execFileSync(
            bins.codex,
            ["mcp", "add", "morphz", ...envArgs, "--", launch.command, ...launch.args],
            {
              env: enrichedEnv,
              stdio: "pipe",
              timeout: 10000,
            },
          );
          return "cli";
        }
        upsertCodexTomlMcp(join(homeDir, ".codex", "config.toml"), launch);
        return "file";
      },
      disconnect: (bins) => {
        if (bins.codex) {
          try {
            execFileSync(bins.codex, ["mcp", "remove", "morphz"], {
              env: enrichedEnv,
              stdio: "pipe",
              timeout: 10000,
            });
            return;
          } catch {
            // Fall through to file cleanup if CLI returned error.
          }
        }
        const cfg = join(homeDir, ".codex", "config.toml");
        if (existsSync(cfg)) {
          const updated = removeCodexTomlSection(readFileSync(cfg, "utf8"));
          writeFileAtomic(cfg, updated);
        }
      },
    },
    {
      id: "claude-code",
      name: "Claude Code",
      kind: "agent",
      defaultRole: "开发",
      description: "终端编程智能体",
      configPath: join(homeDir, ".claude.json"),
      method: "cli",
      outboundDriver: "claude-code",
      detectOutbound: (bins) => ({
        supported: Boolean(bins.claude),
        note: bins.claude
          ? "可由 Morphz 主动调用，也可主动连入"
          : "未找到 claude 命令，暂仅支持对方连入",
      }),
      detectInstalled: (bins) =>
        Boolean(bins.claude) ||
        existsSync(join(homeDir, ".claude.json")) ||
        existsSync(join(homeDir, ".claude", "settings.json")),
      inspect: () => inspectJsonMcp(join(homeDir, ".claude.json")),
      readToken: () => readJsonMcpToken(join(homeDir, ".claude.json")),
      connect: (bins, launch) => {
        if (bins.claude) {
          try {
            execFileSync(
              bins.claude,
              ["mcp", "remove", "-s", "user", "morphz"],
              { env: enrichedEnv, stdio: "pipe", timeout: 10000 },
            );
          } catch {
            // Ignore when absent.
          }
          const envArgs = Object.entries(launch.env).flatMap(([k, v]) => [
            "-e",
            `${k}=${v}`,
          ]);
          execFileSync(
            bins.claude,
            [
              "mcp",
              "add",
              "-s",
              "user",
              "morphz",
              ...envArgs,
              "--",
              launch.command,
              ...launch.args,
            ],
            { env: enrichedEnv, stdio: "pipe", timeout: 10000 },
          );
          return "cli";
        }
        mergeJsonMcp(join(homeDir, ".claude.json"), launch);
        return "file";
      },
      disconnect: (bins) => {
        if (bins.claude) {
          try {
            execFileSync(
              bins.claude,
              ["mcp", "remove", "-s", "user", "morphz"],
              { env: enrichedEnv, stdio: "pipe", timeout: 10000 },
            );
            return;
          } catch {
            // Fallback to JSON cleanup.
          }
        }
        removeJsonMcp(join(homeDir, ".claude.json"));
      },
    },
    {
      id: "cursor",
      name: "Cursor",
      kind: "agent",
      defaultRole: "开发",
      description: "AI 代码编辑器",
      configPath: join(homeDir, ".cursor", "mcp.json"),
      method: "json",
      outboundDriver: "cursor-cli",
      detectOutbound: (bins) => ({
        supported: Boolean(bins.cursorAgent),
        note: bins.cursorAgent
          ? "可由 Morphz 主动调用，也可主动连入"
          : "仅支持对方连入，安装 Cursor CLI 后可由 Morphz 主动调用",
      }),
      detectInstalled: () =>
        (platform === "darwin" && existsSync("/Applications/Cursor.app")) ||
        existsSync(join(homeDir, ".cursor")),
      inspect: () => inspectJsonMcp(join(homeDir, ".cursor", "mcp.json")),
      readToken: () => readJsonMcpToken(join(homeDir, ".cursor", "mcp.json")),
      connect: (_bins, launch) => {
        mergeJsonMcp(join(homeDir, ".cursor", "mcp.json"), launch);
        return "file";
      },
      disconnect: () => {
        removeJsonMcp(join(homeDir, ".cursor", "mcp.json"));
      },
    },
    {
      id: "antigravity",
      name: "Antigravity",
      kind: "agent",
      defaultRole: "开发",
      description: "AI 开发工具",
      configPath: antigravityPrimaryConfigPath,
      method: "json",
      outboundDriver: "agy",
      detectOutbound: (bins) => ({
        supported: Boolean(bins.agy),
        note: bins.agy
          ? "可由 Morphz 主动调用，也可主动连入"
          : "未找到 agy 命令，暂仅支持对方连入",
      }),
      detectInstalled: (bins) =>
        Boolean(bins.agy) ||
        (platform === "darwin" && existsSync("/Applications/Antigravity.app")) ||
        existsSync(join(homeDir, ".gemini", "config")) ||
        existsSync(join(homeDir, ".gemini", "antigravity")),
      inspect: () => inspectJsonMcp(antigravityPrimaryConfigPath),
      readToken: () => readJsonMcpToken(antigravityPrimaryConfigPath),
      connect: (_bins, launch) => {
        mergeJsonMcp(antigravityPrimaryConfigPath, launch);
        try {
          removeJsonMcp(antigravityLegacyConfigPath);
        } catch {
          // Ignore malformed legacy config during cleanup.
        }
        const bridgeTemplatePath = resolve(__dirname, "antigravity-ui-bridge.mjs");
        const bridgeSource = readFileSync(bridgeTemplatePath, "utf8");
        writeFileAtomic(antigravitySidecarScriptPath, bridgeSource);
        const sidecarManifest = {
          display_name: "Morphz Bridge",
          description: "将 Morphz 的反重力协作消息桥接到 Antigravity 桌面端会话",
          command: launch.command,
          args: [antigravitySidecarScriptPath],
          restart_policy: "always",
          env: launch.env,
        };
        writeFileAtomic(
          antigravitySidecarManifestPath,
          JSON.stringify(sidecarManifest, null, 2) + "\n",
        );
        return "file";
      },
      disconnect: () => {
        removeJsonMcp(antigravityPrimaryConfigPath);
        try {
          removeJsonMcp(antigravityLegacyConfigPath);
        } catch {
          // Ignore malformed legacy config during cleanup.
        }
        rmSync(antigravitySidecarDir, { recursive: true, force: true });
      },
    },
    {
      id: "claude-desktop",
      name: "Claude Desktop",
      kind: "agent",
      defaultRole: "助手",
      description: "桌面端智能体",
      configPath: claudeDesktopConfigPath,
      method: "json",
      outboundDriver: null,
      detectOutbound: () => ({
        supported: false,
        note: "桌面应用仅支持主动连入，不支持由 Morphz 反向调用",
      }),
      detectInstalled: () =>
        (platform === "darwin" && existsSync("/Applications/Claude.app")) ||
        existsSync(dirname(claudeDesktopConfigPath)),
      inspect: () => inspectJsonMcp(claudeDesktopConfigPath),
      readToken: () => readJsonMcpToken(claudeDesktopConfigPath),
      connect: (_bins, launch) => {
        mergeJsonMcp(claudeDesktopConfigPath, launch);
        return "file";
      },
      disconnect: () => {
        removeJsonMcp(claudeDesktopConfigPath);
      },
    },
    {
      id: "gemini-cli",
      name: "Gemini CLI",
      kind: "agent",
      defaultRole: "开发",
      description: "终端智能体",
      configPath: join(homeDir, ".gemini", "settings.json"),
      method: "json",
      outboundDriver: "gemini-cli",
      detectOutbound: (bins) => ({
        supported: Boolean(bins.gemini),
        note: bins.gemini
          ? "可由 Morphz 主动调用，也可主动连入"
          : "未找到 gemini 命令，暂仅支持对方连入",
      }),
      detectInstalled: (bins) =>
        Boolean(bins.gemini) ||
        existsSync(join(homeDir, ".gemini", "settings.json")),
      inspect: () => inspectJsonMcp(join(homeDir, ".gemini", "settings.json")),
      readToken: () => readJsonMcpToken(join(homeDir, ".gemini", "settings.json")),
      connect: (_bins, launch) => {
        mergeJsonMcp(join(homeDir, ".gemini", "settings.json"), launch);
        return "file";
      },
      disconnect: () => {
        removeJsonMcp(join(homeDir, ".gemini", "settings.json"));
      },
    },
  ];

  const byId = new Map(toolSpecs.map((spec) => [spec.id, spec]));

  function resolveBinaries() {
    return {
      codex: findExecutable("codex", enrichedEnv),
      claude: findExecutable("claude", enrichedEnv),
      agy: findExecutable("agy", enrichedEnv),
      gemini: findExecutable("gemini", enrichedEnv),
      cursorAgent: findExecutable("cursor-agent", enrichedEnv),
    };
  }

  function discover() {
    const bins = resolveBinaries();
    return toolSpecs.map((spec) => {
      const installed = spec.detectInstalled(bins);
      const status = installed
        ? spec.inspect()
        : { configured: false, configuredTokenPrefix: null };
      const outbound = spec.detectOutbound(bins);
      return {
        id: spec.id,
        name: spec.name,
        kind: spec.kind,
        defaultRole: spec.defaultRole,
        description: spec.description,
        installed,
        configured: status.configured,
        configuredTokenPrefix: status.configuredTokenPrefix,
        configPath: formatDisplayPath(spec.configPath, homeDir),
        method: spec.method,
        outboundDriver: outbound.supported ? spec.outboundDriver : null,
        outboundSupported: outbound.supported,
        outboundCapabilityLabel: outbound.supported ? "双向协作" : "仅可连入",
        outboundNote: outbound.note,
      };
    });
  }

  function connect(request) {
    if (!request || typeof request !== "object") {
      throw new Error("接入请求参数无效。");
    }
    const spec = byId.get(request.toolId);
    if (!spec) {
      throw new Error(`不支持的本机工具：${String(request.toolId || "")}`);
    }
    let token = typeof request.token === "string" ? request.token.trim() : "";
    if (!token && request.reuseExistingToken === true) {
      const existing =
        typeof spec.readToken === "function" ? spec.readToken() : null;
      const expectedPrefix =
        typeof request.expectedTokenPrefix === "string"
          ? request.expectedTokenPrefix.trim()
          : "";
      if (
        !existing ||
        !expectedPrefix ||
        !tokenPrefixMatches(expectedPrefix, safeTokenPrefix(existing))
      ) {
        throw new Error("未能从现有配置读取到匹配的访问令牌，请重新生成连接。");
      }
      token = existing.trim();
    }
    if (!token.startsWith("mz_") || token.length < 16 || token.length > 256) {
      throw new Error("无效的令牌格式。");
    }
    let serverUrl;
    if (request.serverUrl !== undefined && request.serverUrl !== null && request.serverUrl !== "") {
      if (typeof request.serverUrl !== "string" || request.serverUrl.length > 512) {
        throw new Error("无效的服务地址。");
      }
      const parsed = new URL(request.serverUrl);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new Error("服务地址协议必须是 http 或 https。");
      }
      serverUrl = parsed.origin + parsed.pathname.replace(/\/+$/, "");
    }
    const bins = resolveBinaries();
    const launch = resolveMorphzMcpLaunch({
      appRoot,
      enrichedEnv,
      token,
      serverUrl,
    });
    if (!isAbsolute(launch.command)) {
      throw new Error("未找到可用的 Node 运行时。");
    }
    let method;
    try {
      method = spec.connect(bins, launch);
    } catch {
      // Never leak env token in command-line stderr errors.
      throw new Error(`写入 ${spec.name} 配置失败，请检查文件权限或格式。`);
    }
    return {
      toolId: spec.id,
      configPath: formatDisplayPath(spec.configPath, homeDir),
      method,
    };
  }

  function disconnect(request) {
    if (!request || typeof request !== "object") {
      throw new Error("断开请求参数无效。");
    }
    const spec = byId.get(request.toolId);
    if (!spec) {
      throw new Error(`不支持的本机工具：${String(request.toolId || "")}`);
    }
    const bins = resolveBinaries();
    try {
      spec.disconnect(bins);
    } catch {
      throw new Error(`移除 ${spec.name} 配置失败。`);
    }
    return {
      toolId: spec.id,
      configPath: formatDisplayPath(spec.configPath, homeDir),
    };
  }

  function syncInstalledSidecars() {
    try {
      if (!existsSync(antigravitySidecarScriptPath)) {
        return { updated: false };
      }
      const bridgeTemplatePath = resolve(__dirname, "antigravity-ui-bridge.mjs");
      if (!existsSync(bridgeTemplatePath)) {
        return { updated: false };
      }
      const desired = readFileSync(bridgeTemplatePath, "utf8");
      const current = readFileSync(antigravitySidecarScriptPath, "utf8");
      if (current === desired) {
        return { updated: false };
      }
      writeFileAtomic(antigravitySidecarScriptPath, desired);
      return { updated: true, path: antigravitySidecarScriptPath };
    } catch {
      return { updated: false };
    }
  }

  return { discover, connect, disconnect, syncInstalledSidecars };
}

module.exports = { createLocalAgentIntegrations };
