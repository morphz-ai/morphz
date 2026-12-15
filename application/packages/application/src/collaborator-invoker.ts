import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import type {
  CollaboratorInvocationPermissionMode,
  CollaboratorInvocationView,
  CollaboratorOutboundDriver,
} from "../../core/src/collaborators.js";
import type {
  CollaboratorInvocationRow,
  CollaboratorRow,
  PlatformActor,
  PlatformStore,
} from "../../platform/src/store.js";
import { DomainError } from "../../core/src/model.js";

export type LocalCliDriverId =
  | "codex"
  | "claude-code"
  | "agy"
  | "gemini-cli"
  | "cursor-cli";

export type DriverAvailability = {
  driver: CollaboratorOutboundDriver;
  available: boolean;
  binaryName: string | null;
  binaryPath: string | null;
  reason: string;
};

export type DriverLaunchRequest = {
  prompt: string;
  cwd: string;
  permissionMode: CollaboratorInvocationPermissionMode;
  extraDirs: string[];
  resumeSessionId?: string | null;
  tempLogFile?: string;
};

export type DriverLaunchSpec = {
  args: string[];
  stdin?: string;
  tempLogFile?: string;
  env?: Record<string, string>;
};

export type DriverStreamState = {
  externalSessionId: string | null;
  progressText: string | null;
  finalOutput: string | null;
  messageTexts: string[];
  rawStdoutLines: string[];
  stderrLines: string[];
};

interface OutboundDriverAdapter {
  readonly id: LocalCliDriverId;
  readonly binaryName: string;
  readonly lineMode: "jsonl" | "text";
  buildInvocation(req: DriverLaunchRequest): DriverLaunchSpec;
  parseStdoutLine(line: string, state: DriverStreamState): void;
  finalize?(state: DriverStreamState, spec: DriverLaunchSpec): void;
}

const CLI_DRIVER_BINARIES: Record<LocalCliDriverId, string> = {
  codex: "codex",
  "claude-code": "claude",
  agy: "agy",
  "gemini-cli": "gemini",
  "cursor-cli": "cursor-agent",
};

export function isLocalCliDriver(
  driver: CollaboratorOutboundDriver | null | undefined,
): driver is LocalCliDriverId {
  return Boolean(driver && driver in CLI_DRIVER_BINARIES);
}

export function driverDisplayName(driver: CollaboratorOutboundDriver): string {
  switch (driver) {
    case "codex":
      return "Codex";
    case "claude-code":
      return "Claude Code";
    case "agy":
      return "Antigravity";
    case "gemini-cli":
      return "Gemini CLI";
    case "cursor-cli":
      return "Cursor CLI";
    case "acp":
      return "ACP";
    case "a2a":
      return "A2A";
    case "custom":
      return "自定义命令行";
  }
}

export function buildEnrichedPathEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  homeDir = homedir(),
): NodeJS.ProcessEnv {
  const extraDirs = [
    join(homeDir, ".local", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    join(homeDir, ".npm-global", "bin"),
    join(homeDir, ".volta", "bin"),
  ];
  const existing = (baseEnv.PATH || "").split(delimiter).filter(Boolean);
  const merged = [...new Set([...existing, ...extraDirs])];
  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    PATH: merged.join(delimiter),
  };
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

export function findExecutable(
  name: string,
  env: NodeJS.ProcessEnv = buildEnrichedPathEnv(),
): string | null {
  const dirs = (env.PATH || "").split(delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export type BinaryResolver = (binaryName: string) => string | null;

function safeJsonParse(line: string): Record<string, unknown> | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function extractTextFromContentArray(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const rec = block as Record<string, unknown>;
    if (rec.type === "text" && typeof rec.text === "string") {
      parts.push(rec.text);
    } else if (typeof rec.content === "string") {
      parts.push(rec.content);
    }
  }
  return parts.join("");
}

function codexSandboxFlag(mode: CollaboratorInvocationPermissionMode): string {
  if (mode === "readonly") return "read-only";
  if (mode === "full-access") return "danger-full-access";
  return "workspace-write";
}

function claudePermissionFlag(
  mode: CollaboratorInvocationPermissionMode,
): string {
  if (mode === "readonly") return "plan";
  if (mode === "full-access") return "bypassPermissions";
  return "acceptEdits";
}

const codexDriver: OutboundDriverAdapter = {
  id: "codex",
  binaryName: "codex",
  lineMode: "jsonl",
  buildInvocation(req) {
    if (req.resumeSessionId) {
      return {
        args: [
          "exec",
          "resume",
          "--json",
          "--skip-git-repo-check",
          ...(req.permissionMode === "full-access"
            ? ["--dangerously-bypass-approvals-and-sandbox"]
            : []),
          req.resumeSessionId,
          "-",
        ],
        stdin: req.prompt,
      };
    }
    return {
      args: [
        "exec",
        "--json",
        "--skip-git-repo-check",
        "-C",
        req.cwd,
        "-s",
        codexSandboxFlag(req.permissionMode),
        ...req.extraDirs.flatMap((dir) => ["--add-dir", dir]),
        "-",
      ],
      stdin: req.prompt,
    };
  },
  parseStdoutLine(line, state) {
    const obj = safeJsonParse(line);
    if (!obj) {
      if (line.trim()) state.rawStdoutLines.push(line);
      return;
    }
    const threadId =
      asNonEmptyString(obj.thread_id) ?? asNonEmptyString(obj.session_id);
    if (threadId) state.externalSessionId = threadId;
    const type = asNonEmptyString(obj.type);
    const item =
      obj.item && typeof obj.item === "object"
        ? (obj.item as Record<string, unknown>)
        : null;
    if (!item) return;
    const itemType = asNonEmptyString(item.type);
    if (type === "item.started") {
      if (itemType === "command_execution") {
        const cmd = asNonEmptyString(item.command);
        state.progressText = cmd ? `正在执行：${cmd.slice(0, 120)}` : "正在执行命令";
      } else if (itemType === "mcp_tool_call") {
        const tool = asNonEmptyString(item.tool) ?? asNonEmptyString(item.server);
        state.progressText = tool ? `正在调用工具：${tool}` : "正在调用外部工具";
      } else if (itemType === "reasoning") {
        state.progressText = "正在分析问题";
      }
      return;
    }
    if (type === "item.completed") {
      if (itemType === "agent_message" || itemType === "message") {
        const text =
          asNonEmptyString(item.text) ??
          extractTextFromContentArray(item.content);
        if (text) {
          state.messageTexts.push(text);
          state.progressText = "已生成回复";
        }
      } else if (itemType === "command_execution") {
        const cmd = asNonEmptyString(item.command);
        if (cmd) state.progressText = `已完成：${cmd.slice(0, 120)}`;
      }
    }
  },
};

const claudeCodeDriver: OutboundDriverAdapter = {
  id: "claude-code",
  binaryName: "claude",
  lineMode: "jsonl",
  buildInvocation(req) {
    return {
      args: [
        "-p",
        "--output-format",
        "stream-json",
        "--verbose",
        "--permission-mode",
        claudePermissionFlag(req.permissionMode),
        ...req.extraDirs.flatMap((dir) => ["--add-dir", dir]),
        ...(req.resumeSessionId ? ["--resume", req.resumeSessionId] : []),
      ],
      stdin: req.prompt,
    };
  },
  parseStdoutLine(line, state) {
    const obj = safeJsonParse(line);
    if (!obj) {
      if (line.trim()) state.rawStdoutLines.push(line);
      return;
    }
    const sessionId = asNonEmptyString(obj.session_id);
    if (sessionId) state.externalSessionId = sessionId;
    const type = asNonEmptyString(obj.type);
    if (type === "assistant") {
      const msg =
        obj.message && typeof obj.message === "object"
          ? (obj.message as Record<string, unknown>)
          : obj;
      const content = msg.content;
      if (Array.isArray(content)) {
        for (const block of content) {
          if (!block || typeof block !== "object") continue;
          const b = block as Record<string, unknown>;
          if (b.type === "text" && typeof b.text === "string" && b.text.trim()) {
            state.messageTexts.push(b.text);
          } else if (b.type === "tool_use" && typeof b.name === "string") {
            state.progressText = `正在调用工具：${b.name}`;
          }
        }
      } else {
        const text = extractTextFromContentArray(content);
        if (text) state.messageTexts.push(text);
      }
      return;
    }
    if (type === "result") {
      const resultText = asNonEmptyString(obj.result);
      if (resultText) state.finalOutput = resultText;
      state.progressText = obj.is_error ? "执行失败" : "已完成";
    }
  },
};

function extractAgyConversationId(text: string): string | null {
  const match =
    /(?:conversation|cascade)[_\s-]?id["':=\s]+([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(
      text,
    );
  return match?.[1] ?? null;
}

const agyDriver: OutboundDriverAdapter = {
  id: "agy",
  binaryName: "agy",
  lineMode: "text",
  buildInvocation(req) {
    const args: string[] = [];
    if (req.resumeSessionId) {
      args.push("--conversation", req.resumeSessionId);
    }
    args.push(
      "--mode",
      req.permissionMode === "readonly" ? "plan" : "accept-edits",
    );
    if (req.permissionMode === "full-access") {
      args.push("--dangerously-skip-permissions");
    } else {
      args.push("--sandbox");
    }
    for (const dir of req.extraDirs) {
      args.push("--add-dir", dir);
    }
    args.push("--print-timeout", "15m");
    if (req.tempLogFile) {
      args.push("--log-file", req.tempLogFile);
    }
    args.push("-p", req.prompt);
    return {
      args,
      tempLogFile: req.tempLogFile,
    };
  },
  parseStdoutLine(line, state) {
    state.rawStdoutLines.push(line);
    const trimmed = line.trim();
    if (trimmed) {
      state.progressText = trimmed.slice(0, 140);
      const id = extractAgyConversationId(trimmed);
      if (id) state.externalSessionId = id;
    }
  },
  finalize(state, spec) {
    if (!state.externalSessionId && state.stderrLines.length > 0) {
      const id = extractAgyConversationId(state.stderrLines.join("\n"));
      if (id) state.externalSessionId = id;
    }
    if (spec.tempLogFile) {
      try {
        if (existsSync(spec.tempLogFile)) {
          if (!state.externalSessionId) {
            const logText = readFileSync(spec.tempLogFile, "utf8");
            const id = extractAgyConversationId(logText);
            if (id) state.externalSessionId = id;
          }
          unlinkSync(spec.tempLogFile);
        }
      } catch {
        // Best-effort log extraction & temp cleanup.
      }
    }
  },
};

const geminiCliDriver: OutboundDriverAdapter = {
  id: "gemini-cli",
  binaryName: "gemini",
  lineMode: "jsonl",
  buildInvocation(req) {
    return {
      args: [
        "-p",
        req.prompt,
        "--output-format",
        "stream-json",
        ...(req.permissionMode === "readonly" ? ["--sandbox"] : []),
        ...(req.resumeSessionId ? ["--resume", req.resumeSessionId] : []),
      ],
    };
  },
  parseStdoutLine(line, state) {
    const obj = safeJsonParse(line);
    if (!obj) {
      if (line.trim()) state.rawStdoutLines.push(line);
      return;
    }
    const sessionId =
      asNonEmptyString(obj.session_id) ?? asNonEmptyString(obj.sessionId);
    if (sessionId) state.externalSessionId = sessionId;
    const type = asNonEmptyString(obj.type);
    if (type === "message" && obj.role === "assistant") {
      const text =
        asNonEmptyString(obj.content) ??
        extractTextFromContentArray(obj.content);
      if (text) state.messageTexts.push(text);
    } else if (type === "tool_use") {
      const name = asNonEmptyString(obj.tool_name) ?? asNonEmptyString(obj.name);
      if (name) state.progressText = `正在调用工具：${name}`;
    } else if (type === "result") {
      const response =
        asNonEmptyString(obj.response) ?? asNonEmptyString(obj.result);
      if (response) state.finalOutput = response;
      state.progressText = "已完成";
    }
  },
};

const cursorCliDriver: OutboundDriverAdapter = {
  id: "cursor-cli",
  binaryName: "cursor-agent",
  lineMode: "jsonl",
  buildInvocation(req) {
    return {
      args: [
        "-p",
        "--output-format",
        "stream-json",
        ...(req.resumeSessionId ? ["--resume", req.resumeSessionId] : []),
        req.prompt,
      ],
    };
  },
  parseStdoutLine(line, state) {
    const obj = safeJsonParse(line);
    if (!obj) {
      if (line.trim()) state.rawStdoutLines.push(line);
      return;
    }
    const sessionId =
      asNonEmptyString(obj.session_id) ?? asNonEmptyString(obj.chat_id);
    if (sessionId) state.externalSessionId = sessionId;
    const type = asNonEmptyString(obj.type);
    if (type === "assistant") {
      const msg =
        obj.message && typeof obj.message === "object"
          ? (obj.message as Record<string, unknown>)
          : obj;
      const text =
        asNonEmptyString(msg.text) ?? extractTextFromContentArray(msg.content);
      if (text) state.messageTexts.push(text);
    } else if (type === "result") {
      const resultText = asNonEmptyString(obj.result);
      if (resultText) state.finalOutput = resultText;
      state.progressText = "已完成";
    }
  },
};

const DRIVERS: Record<LocalCliDriverId, OutboundDriverAdapter> = {
  codex: codexDriver,
  "claude-code": claudeCodeDriver,
  agy: agyDriver,
  "gemini-cli": geminiCliDriver,
  "cursor-cli": cursorCliDriver,
};

export function inspectOutboundDriverAvailability(
  env: NodeJS.ProcessEnv = buildEnrichedPathEnv(),
  binaryResolver?: BinaryResolver,
): Record<LocalCliDriverId, DriverAvailability> {
  const resolveBin: BinaryResolver =
    binaryResolver ?? ((bin) => findExecutable(bin, env));
  const out = {} as Record<LocalCliDriverId, DriverAvailability>;
  for (const id of Object.keys(CLI_DRIVER_BINARIES) as LocalCliDriverId[]) {
    const binaryName = CLI_DRIVER_BINARIES[id];
    const binaryPath = resolveBin(binaryName);
    out[id] = binaryPath
      ? {
          driver: id,
          available: true,
          binaryName,
          binaryPath,
          reason: `已就绪 (${binaryName})`,
        }
      : {
          driver: id,
          available: false,
          binaryName,
          binaryPath: null,
          reason: `未在本机 PATH 中找到 ${binaryName} 命令`,
        };
  }
  return out;
}

export function resolveCollaboratorDriverAdapter(
  driver: CollaboratorOutboundDriver,
): OutboundDriverAdapter | null {
  return isLocalCliDriver(driver) ? DRIVERS[driver] : null;
}

export function toInvocationView(
  row: CollaboratorInvocationRow,
): CollaboratorInvocationView {
  return {
    id: row.invocation_id,
    tenantId: row.tenant_id,
    ownerPrincipalId: row.owner_principal_id,
    collaboratorId: row.collaborator_id,
    conversationId: row.conversation_id,
    taskId: row.task_id,
    initiatedByInputId: row.initiated_by_input_id,
    driver: row.driver,
    status: row.status,
    prompt: row.prompt,
    cwd: row.cwd,
    permissionMode: row.permission_mode,
    externalSessionId: row.external_session_id,
    resumedSessionId: row.resumed_session_id,
    outputText: row.output_text,
    progressText: row.progress_text,
    errorMessage: row.error_message,
    exitCode: row.exit_code,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export type SpawnProcessFn = (
  command: string,
  args: string[],
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    stdio: ["pipe", "pipe", "pipe"];
    detached: false;
  },
) => ChildProcess;

type ActiveInvocation = {
  invocationId: string;
  tenantId: string;
  child: ChildProcess;
  cancelled: boolean;
  donePromise: Promise<CollaboratorInvocationView>;
  cancel: () => void;
};

export class CollaboratorInvoker {
  private readonly env: NodeJS.ProcessEnv;
  private readonly resolveBinary: BinaryResolver;
  private readonly spawnProcess: SpawnProcessFn;
  private readonly tempDir: string;
  private readonly activeRuns = new Map<string, ActiveInvocation>();

  constructor(
    private readonly options: {
      platform: PlatformStore;
      env?: NodeJS.ProcessEnv;
      binaryResolver?: BinaryResolver;
      spawnImpl?: SpawnProcessFn;
      tempDir?: string;
      onChanged?: () => void;
    },
  ) {
    this.env = options.env ?? buildEnrichedPathEnv();
    this.resolveBinary =
      options.binaryResolver ?? ((bin) => findExecutable(bin, this.env));
    this.spawnProcess =
      options.spawnImpl ??
      ((command, args, opts) => spawn(command, args, opts));
    this.tempDir = options.tempDir ?? tmpdir();
  }

  driverAvailability(driver: CollaboratorOutboundDriver | null): DriverAvailability {
    if (!driver) {
      return {
        driver: "custom",
        available: false,
        binaryName: null,
        binaryPath: null,
        reason: "未配置主动调用驱动",
      };
    }
    if (!isLocalCliDriver(driver)) {
      return {
        driver,
        available: false,
        binaryName: null,
        binaryPath: null,
        reason: `当前版本暂未启用 ${driverDisplayName(driver)} 协议驱动`,
      };
    }
    const binaryName = CLI_DRIVER_BINARIES[driver];
    const binaryPath = this.resolveBinary(binaryName);
    if (!binaryPath) {
      return {
        driver,
        available: false,
        binaryName,
        binaryPath: null,
        reason: `未在本机找到 ${binaryName} 命令`,
      };
    }
    return {
      driver,
      available: true,
      binaryName,
      binaryPath,
      reason: "已就绪",
    };
  }

  async startInvocation(
    actor: PlatformActor,
    collaborator: CollaboratorRow,
    params: {
      prompt: string;
      storedPrompt?: string;
      cwd: string;
      extraDirs?: string[];
      permissionMode: CollaboratorInvocationPermissionMode;
      taskId?: string | null;
      initiatedByInputId?: string | null;
      resumeSessionId?: string | null;
      waitSeconds?: number;
    },
  ): Promise<CollaboratorInvocationView> {
    if (!collaborator.outbound_driver) {
      throw new DomainError(
        "forbidden",
        `${collaborator.name} 当前仅支持对方连入 Morphz，不支持由 Morphz 主动调用。`,
      );
    }
    if (!collaborator.outbound_enabled) {
      throw new DomainError(
        "forbidden",
        `${collaborator.name} 已在设置中关闭 Morphz 主动调用。`,
      );
    }
    const adapter = resolveCollaboratorDriverAdapter(
      collaborator.outbound_driver,
    );
    if (!adapter) {
      throw new DomainError(
        "invalid",
        `暂不支持通过 ${driverDisplayName(collaborator.outbound_driver)} 主动调用。`,
      );
    }
    const binaryPath = this.resolveBinary(adapter.binaryName);
    if (!binaryPath) {
      throw new DomainError(
        "invalid",
        `本机未找到 ${adapter.binaryName} 命令，无法调用 ${collaborator.name}。`,
      );
    }

    const invocationId = `inv_${randomBytes(10).toString("hex")}`;
    const tenantId = collaborator.tenant_id;
    const storedPrompt = params.storedPrompt ?? params.prompt;
    const tempLogFile =
      adapter.id === "agy"
        ? join(this.tempDir, `morphz-agy-${invocationId}.log`)
        : undefined;

    const launch = adapter.buildInvocation({
      prompt: params.prompt,
      cwd: params.cwd,
      permissionMode: params.permissionMode,
      extraDirs: params.extraDirs ?? [],
      resumeSessionId: params.resumeSessionId ?? null,
      tempLogFile,
    });

    await this.options.platform.createCollaboratorInvocation(actor, {
      invocationId,
      collaboratorId: collaborator.collaborator_id,
      conversationId: collaborator.conversation_id,
      taskId: params.taskId ?? null,
      initiatedByInputId: params.initiatedByInputId ?? null,
      driver: adapter.id,
      prompt: storedPrompt,
      cwd: params.cwd,
      permissionMode: params.permissionMode,
      resumedSessionId: params.resumeSessionId ?? null,
    });
    this.options.onChanged?.();

    const child = this.spawnProcess(binaryPath, launch.args, {
      cwd: params.cwd,
      env: launch.env ? { ...this.env, ...launch.env } : { ...this.env },
      stdio: ["pipe", "pipe", "pipe"],
      detached: false,
    });

    if (child.stdin) {
      if (launch.stdin !== undefined) {
        child.stdin.write(launch.stdin, "utf8");
      }
      child.stdin.end();
    }

    const state: DriverStreamState = {
      externalSessionId: params.resumeSessionId ?? null,
      progressText: null,
      finalOutput: null,
      messageTexts: [],
      rawStdoutLines: [],
      stderrLines: [],
    };

    let writeQueue = Promise.resolve();
    const enqueueUpdate = (
      patch: Parameters<PlatformStore["updateCollaboratorInvocationInternal"]>[2],
    ) => {
      writeQueue = writeQueue
        .then(async () => {
          await this.options.platform.updateCollaboratorInvocationInternal(
            tenantId,
            invocationId,
            patch,
          );
          this.options.onChanged?.();
        })
        .catch(() => {});
      return writeQueue;
    };

    let lastFlushedAt = 0;
    let lastFlushedProgress: string | null = null;
    let lastFlushedSessionId: string | null = null;
    const maybeFlushProgress = (force = false) => {
      const now = Date.now();
      const sessionChanged =
        state.externalSessionId !== lastFlushedSessionId &&
        Boolean(state.externalSessionId);
      const progressChanged = state.progressText !== lastFlushedProgress;
      if (!force && !sessionChanged && (!progressChanged || now - lastFlushedAt < 1500)) {
        return;
      }
      if (!sessionChanged && !progressChanged) return;
      lastFlushedAt = now;
      lastFlushedProgress = state.progressText;
      lastFlushedSessionId = state.externalSessionId;
      void enqueueUpdate({
        externalSessionId: state.externalSessionId,
        progressText: state.progressText,
      });
    };

    let stdoutBuffer = "";
    let stderrBuffer = "";
    const handleChunk = (buffer: string, chunk: Buffer, isStderr: boolean) => {
      const combined = buffer + chunk.toString("utf8");
      const lines = combined.split(/\r?\n/);
      const tail = lines.pop() ?? "";
      for (const line of lines) {
        if (isStderr) {
          if (line.trim()) state.stderrLines.push(line);
        } else {
          adapter.parseStdoutLine(line, state);
          maybeFlushProgress(false);
        }
      }
      return tail;
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutBuffer = handleChunk(stdoutBuffer, chunk, false);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrBuffer = handleChunk(stderrBuffer, chunk, true);
    });

    const activeRun: ActiveInvocation = {
      invocationId,
      tenantId,
      child,
      cancelled: false,
      donePromise: undefined as unknown as Promise<CollaboratorInvocationView>,
      cancel: () => {
        activeRun.cancelled = true;
        try {
          child.kill("SIGTERM");
          const killTimer = setTimeout(() => {
            if (!child.killed) {
              try {
                child.kill("SIGKILL");
              } catch {
                // Ignore if already exited.
              }
            }
          }, 3000);
          killTimer.unref?.();
        } catch {
          // Ignore kill failures if process already exited.
        }
      },
    };

    activeRun.donePromise = new Promise<CollaboratorInvocationView>((resolve) => {
      let settled = false;
      const finish = async (
        exitCode: number | null,
        spawnErr?: Error,
      ) => {
        if (settled) return;
        settled = true;
        if (stdoutBuffer) {
          adapter.parseStdoutLine(stdoutBuffer, state);
          stdoutBuffer = "";
        }
        if (stderrBuffer && stderrBuffer.trim()) {
          state.stderrLines.push(stderrBuffer);
          stderrBuffer = "";
        }
        adapter.finalize?.(state, launch);

        const joinedMessages = state.messageTexts.join("\n\n").trim();
        const fallbackStdout = state.rawStdoutLines.join("\n").trim();
        const outputText =
          state.finalOutput?.trim() ||
          joinedMessages ||
          fallbackStdout ||
          null;
        const stderrTail = state.stderrLines.slice(-8).join("\n").trim();

        const status = activeRun.cancelled
          ? "cancelled"
          : !spawnErr && exitCode === 0
            ? "completed"
            : "failed";
        const errorMessage =
          status === "cancelled"
            ? "调用已取消。"
            : status === "failed"
              ? spawnErr?.message ||
                stderrTail ||
                `进程退出码 ${exitCode ?? "unknown"}`
              : null;

        await enqueueUpdate({
          status,
          externalSessionId: state.externalSessionId,
          outputText,
          progressText:
            status === "completed"
              ? "已完成"
              : status === "cancelled"
                ? "已取消"
                : "执行失败",
          errorMessage,
          exitCode: exitCode ?? null,
          finishedAt: new Date().toISOString(),
        });
        this.activeRuns.delete(invocationId);
        const finalRow =
          await this.options.platform.getCollaboratorInvocationInternal(
            tenantId,
            invocationId,
          );
        resolve(toInvocationView(finalRow));
      };

      child.once("error", (err) => {
        void finish(null, err);
      });
      child.once("close", (code) => {
        void finish(code);
      });
    });

    this.activeRuns.set(invocationId, activeRun);

    const waitSeconds = Math.max(1, Math.min(150, params.waitSeconds ?? 120));
    return this.awaitRunOrSnapshot(
      tenantId,
      invocationId,
      activeRun,
      waitSeconds,
    );
  }

  private async awaitRunOrSnapshot(
    tenantId: string,
    invocationId: string,
    activeRun: ActiveInvocation,
    waitSeconds: number,
  ): Promise<CollaboratorInvocationView> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutMarker = Symbol("wait-timeout");
    try {
      const winner = await Promise.race([
        activeRun.donePromise,
        new Promise<typeof timeoutMarker>((resolve) => {
          timer = setTimeout(() => resolve(timeoutMarker), waitSeconds * 1000);
          timer.unref?.();
        }),
      ]);
      if (winner !== timeoutMarker) {
        return winner;
      }
      const row =
        await this.options.platform.getCollaboratorInvocationInternal(
          tenantId,
          invocationId,
        );
      return toInvocationView(row);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async waitInvocation(
    actor: PlatformActor,
    invocationId: string,
    waitSeconds = 120,
  ): Promise<CollaboratorInvocationView> {
    const existing = await this.options.platform.getCollaboratorInvocation(
      actor,
      invocationId,
    );
    const activeRun = this.activeRuns.get(invocationId);
    if (!activeRun || existing.status !== "running") {
      return toInvocationView(existing);
    }
    const clamped = Math.max(1, Math.min(150, waitSeconds));
    return this.awaitRunOrSnapshot(
      existing.tenant_id,
      invocationId,
      activeRun,
      clamped,
    );
  }

  async cancelInvocation(
    actor: PlatformActor,
    invocationId: string,
  ): Promise<CollaboratorInvocationView> {
    const existing = await this.options.platform.getCollaboratorInvocation(
      actor,
      invocationId,
    );
    if (existing.status !== "running") {
      return toInvocationView(existing);
    }
    const activeRun = this.activeRuns.get(invocationId);
    if (activeRun) {
      activeRun.cancel();
      return activeRun.donePromise;
    }
    const updated = await this.options.platform.updateCollaboratorInvocation(
      actor,
      invocationId,
      {
        status: "cancelled",
        progressText: "已取消",
        errorMessage: "调用已取消。",
        finishedAt: new Date().toISOString(),
      },
    );
    this.options.onChanged?.();
    return toInvocationView(updated);
  }

  dispose() {
    for (const run of this.activeRuns.values()) {
      run.cancel();
    }
  }
}
