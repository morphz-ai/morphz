import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  fstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, isAbsolute, join, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  CollaboratorBridgeReportInput,
  CollaboratorBridgeSessionsInput,
  CollaboratorBridgeStatus,
  CollaboratorDeliveryState,
  CollaboratorExternalSession,
  CollaboratorInvocationPermissionMode,
  CollaboratorInvocationStatus,
  CollaboratorInvocationView,
  CollaboratorOutboundDriver,
  CollaboratorOutboundPermissionPolicy,
  CollaboratorWatchCheckpoint,
} from "../../core/src/collaborators.js";
import type {
  CollaboratorInvocationOrigin,
  CollaboratorInvocationWatch,
} from "../../platform/src/task-run-admission.js";
import type {
  CollaboratorInvocationRow,
  CollaboratorRow,
  PlatformActor,
  PlatformStore,
} from "../../platform/src/store.js";
import { DomainError } from "../../core/src/model.js";
import { ExternalCollaboratorAdapterRegistry } from "./external-collaborator-adapters.js";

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
  displayName?: string;
};

export type DriverLaunchRequest = {
  prompt: string;
  cwd: string;
  permissionMode: CollaboratorInvocationPermissionMode;
  extraDirs: string[];
  resumeSessionId?: string | null;
  tempLogFile?: string;
  streamJson?: boolean;
  collaboratorId?: string;
  invocationId?: string;
  conversationId?: string;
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
  isError?: boolean;
  errorText?: string | null;
};

export interface OutboundDriverAdapter {
  readonly id: CollaboratorOutboundDriver;
  readonly binaryName: string;
  readonly displayName?: string;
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

export function detectAgyStreamJsonSupport(
  binaryPath: string,
  env: NodeJS.ProcessEnv = buildEnrichedPathEnv(),
): boolean {
  try {
    const out = execFileSync(binaryPath, ["--help"], {
      env,
      encoding: "utf8",
      timeout: 2000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return /--output-format\b/.test(out) && /\bstream-json\b/.test(out);
  } catch (error) {
    const stdout =
      error &&
      typeof error === "object" &&
      "stdout" in error &&
      typeof (error as { stdout?: unknown }).stdout === "string"
        ? (error as { stdout: string }).stdout
        : "";
    const stderr =
      error &&
      typeof error === "object" &&
      "stderr" in error &&
      typeof (error as { stderr?: unknown }).stderr === "string"
        ? (error as { stderr: string }).stderr
        : "";
    const combined = `${stdout}\n${stderr}`;
    return /--output-format\b/.test(combined) && /\bstream-json\b/.test(combined);
  }
}

export function resolveInvocationPermissionMode(
  requested: "inherit" | CollaboratorInvocationPermissionMode,
  partnerPolicy: CollaboratorOutboundPermissionPolicy,
  ceilingMode: CollaboratorInvocationPermissionMode = "full-access",
): CollaboratorInvocationPermissionMode {
  const rankOf = (mode: CollaboratorInvocationPermissionMode) =>
    mode === "readonly" ? 0 : mode === "workspace-write" ? 1 : 2;
  const modeOfRank = (rank: number): CollaboratorInvocationPermissionMode =>
    rank <= 0 ? "readonly" : rank === 1 ? "workspace-write" : "full-access";
  const partnerCap: CollaboratorInvocationPermissionMode =
    partnerPolicy === "readonly"
      ? "readonly"
      : partnerPolicy === "workspace-write"
        ? "workspace-write"
        : "full-access";
  const effectiveCeilingRank = Math.min(rankOf(ceilingMode), rankOf(partnerCap));
  if (requested === "inherit") return modeOfRank(effectiveCeilingRank);
  if (rankOf(requested) > effectiveCeilingRank) {
    throw new DomainError(
      "forbidden",
      `请求的权限 ${requested} 超出当前会话或协作者允许上限（${modeOfRank(effectiveCeilingRank)}）。`,
    );
  }
  return requested;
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
    if (req.streamJson) {
      args.push("--output-format", "stream-json");
    }
    for (const dir of req.extraDirs) {
      args.push("--add-dir", dir);
    }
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
    const obj = safeJsonParse(line);
    if (!obj) {
      state.rawStdoutLines.push(line);
      const trimmed = line.trim();
      if (trimmed) {
        state.progressText = trimmed.slice(0, 140);
        const id = extractAgyConversationId(trimmed);
        if (id) state.externalSessionId = id;
      }
      return;
    }

    const cid =
      asNonEmptyString(obj.conversation_id) ??
      asNonEmptyString(obj.cascade_id) ??
      asNonEmptyString(obj.session_id);
    if (cid) state.externalSessionId = cid;

    const type = asNonEmptyString(obj.type);
    if (type === "init") {
      state.progressText = "已建立反重力会话";
      return;
    }
    if (type === "step_update") {
      const step =
        obj.step && typeof obj.step === "object"
          ? (obj.step as Record<string, unknown>)
          : null;
      const toolName =
        asNonEmptyString(obj.tool_name) ??
        asNonEmptyString(obj.tool) ??
        asNonEmptyString(step?.toolName) ??
        asNonEmptyString(step?.tool);
      if (toolName) {
        state.progressText = `正在调用工具：${toolName}`;
        return;
      }
      const stepText =
        asNonEmptyString(obj.response) ??
        asNonEmptyString(step?.response) ??
        (obj.role !== "user"
          ? (asNonEmptyString(obj.text) ??
            asNonEmptyString(obj.delta) ??
            extractTextFromContentArray(obj.content ?? step?.content))
          : null);
      if (stepText && stepText.trim()) {
        state.messageTexts.push(stepText.trim());
      }
      const statusText =
        asNonEmptyString(obj.progress) ??
        asNonEmptyString(obj.status) ??
        asNonEmptyString(step?.status);
      if (statusText) {
        state.progressText = statusText.slice(0, 120);
      }
      return;
    }
    if (type === "result") {
      const resultText =
        asNonEmptyString(obj.result) ??
        asNonEmptyString(obj.response) ??
        asNonEmptyString(obj.output) ??
        extractTextFromContentArray(obj.content);
      if (resultText) state.finalOutput = resultText;
      const isError =
        Boolean(obj.is_error) ||
        obj.status === "failed" ||
        obj.status === "error";
      state.progressText = isError ? "执行失败" : "已完成";
      return;
    }
    if (type === "error") {
      const msg = asNonEmptyString(obj.message) ?? asNonEmptyString(obj.error);
      if (msg) state.stderrLines.push(msg);
      state.progressText = "执行失败";
      return;
    }

    const fallbackText =
      asNonEmptyString(obj.result) ??
      asNonEmptyString(obj.response) ??
      asNonEmptyString(obj.text);
    if (fallbackText) state.messageTexts.push(fallbackText);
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

export type CollaboratorBridgePollItem = CollaboratorInvocationView & {
  bridgeAction: "dispatch" | "resume_watch";
  watchCheckpoint?: CollaboratorWatchCheckpoint | null;
};

function watchToCheckpoint(
  watch: CollaboratorInvocationWatch | null | undefined,
): CollaboratorWatchCheckpoint | null {
  if (!watch) return null;
  return {
    baselineByteOffset: watch.baselineByteOffset,
    baselineStepIndex: watch.baselineStepIndex,
    baselineUpdateTime: watch.baselineUpdateTime,
    baselineSummary: watch.baselineSummary,
    runState: watch.lastRunState,
    lastActivityAt: watch.lastActivityAt,
  };
}

export function toInvocationView(
  row: CollaboratorInvocationRow,
  watch?: CollaboratorInvocationWatch | null,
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
    ...(watch
      ? {
          deliveryState: watch.deliveryState,
          dispatchedAt: watch.dispatchedAt,
        }
      : {}),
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

const BRIDGE_ONLINE_TTL_MS = 90_000;
const BRIDGE_CAPABLE_DRIVERS: ReadonlySet<CollaboratorOutboundDriver> = new Set([
  "agy",
]);
const SESSION_TAIL_BYTES = 256 * 1024;
const CLAUDE_SESSION_HEAD_BYTES = 16 * 1024;

function readTailLines(filePath: string, maxBytes: number): string[] {
  if (!existsSync(filePath)) return [];
  let fd: number | undefined;
  try {
    fd = openSync(filePath, "r");
    const size = fstatSync(fd).size;
    if (size <= 0) return [];
    const readBytes = Math.min(size, maxBytes);
    const startOffset = size - readBytes;
    const buf = Buffer.allocUnsafe(readBytes);
    const actual = readSync(fd, buf, 0, readBytes, startOffset);
    const lines = buf.subarray(0, actual).toString("utf8").split(/\r?\n/);
    if (startOffset > 0 && lines.length > 0) {
      lines.shift();
    }
    return lines;
  } catch {
    return [];
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close failure.
      }
    }
  }
}

function readHeadText(filePath: string, maxBytes: number): string {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, "r");
    const size = fstatSync(fd).size;
    if (size <= 0) return "";
    const readBytes = Math.min(size, maxBytes);
    const buf = Buffer.allocUnsafe(readBytes);
    const actual = readSync(fd, buf, 0, readBytes, 0);
    return buf.subarray(0, actual).toString("utf8");
  } catch {
    return "";
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close failure.
      }
    }
  }
}

function summarizeSessionTitle(raw: string | null | undefined, fallback: string): string {
  const firstLine = (raw ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  return (firstLine || fallback).slice(0, 120);
}

function unixSecondsToIso(value: unknown): string | null {
  const num = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(num) || num <= 0) return null;
  const ms = num > 1e12 ? num : num * 1000;
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

export function listCodexLocalSessions(options: {
  codexHome?: string;
  env?: NodeJS.ProcessEnv;
  limit?: number;
} = {}): CollaboratorExternalSession[] {
  const env = options.env ?? process.env;
  const codexHome =
    options.codexHome || asNonEmptyString(env.CODEX_HOME) || join(homedir(), ".codex");
  const limit = Math.max(1, Math.min(40, options.limit ?? 30));
  const dbPath = join(codexHome, "state_5.sqlite");

  if (existsSync(dbPath)) {
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      const rows = db
        .prepare(
          "SELECT id, COALESCE(NULLIF(trim(name), ''), trim(title)) AS label, cwd, updated_at " +
            "FROM threads " +
            "WHERE archived = 0 AND agent_role IS NULL AND (source IS NULL OR source NOT LIKE '%subagent%') " +
            "ORDER BY updated_at DESC " +
            "LIMIT ?",
        )
        .all(limit) as Array<{
        id: unknown;
        label: unknown;
        cwd: unknown;
        updated_at: unknown;
      }>;
      const sessions: CollaboratorExternalSession[] = [];
      for (const row of rows) {
        const id = asNonEmptyString(row.id);
        if (!id) continue;
        sessions.push({
          id,
          title: summarizeSessionTitle(
            typeof row.label === "string" ? row.label : null,
            `Codex ${id.slice(0, 8)}`,
          ),
          cwd: asNonEmptyString(row.cwd),
          updatedAt: unixSecondsToIso(row.updated_at),
          source: "local",
        });
      }
      if (sessions.length > 0) return sessions;
    } catch {
      // Fallback to bounded JSONL index if SQLite schema is unavailable.
    } finally {
      try {
        db?.close();
      } catch {
        // Ignore close failure.
      }
    }
  }

  const indexPath = join(codexHome, "session_index.jsonl");
  const lines = readTailLines(indexPath, SESSION_TAIL_BYTES);
  const seen = new Set<string>();
  const sessions: CollaboratorExternalSession[] = [];
  for (let i = lines.length - 1; i >= 0 && sessions.length < limit; i -= 1) {
    const obj = safeJsonParse(lines[i] ?? "");
    if (!obj) continue;
    const id = asNonEmptyString(obj.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    sessions.push({
      id,
      title: summarizeSessionTitle(
        asNonEmptyString(obj.thread_name),
        `Codex ${id.slice(0, 8)}`,
      ),
      cwd: asNonEmptyString(obj.cwd),
      updatedAt: asNonEmptyString(obj.updated_at),
      source: "local",
    });
  }
  return sessions;
}

export function listClaudeLocalSessions(options: {
  claudeHome?: string;
  env?: NodeJS.ProcessEnv;
  limit?: number;
} = {}): CollaboratorExternalSession[] {
  const env = options.env ?? process.env;
  const claudeHome =
    options.claudeHome ||
    asNonEmptyString(env.CLAUDE_CONFIG_DIR) ||
    join(homedir(), ".claude");
  const projectsDir = join(claudeHome, "projects");
  if (!existsSync(projectsDir)) return [];
  const limit = Math.max(1, Math.min(40, options.limit ?? 30));

  let projectDirs: Array<{ path: string; mtimeMs: number }> = [];
  try {
    const entries = readdirSync(projectsDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const fullDir = join(projectsDir, entry.name);
      try {
        projectDirs.push({ path: fullDir, mtimeMs: statSync(fullDir).mtimeMs });
      } catch {
        // Ignore inaccessible folder.
      }
    }
  } catch {
    return [];
  }
  projectDirs.sort((a, b) => b.mtimeMs - a.mtimeMs);
  projectDirs = projectDirs.slice(0, 20);

  const fileCandidates: Array<{ path: string; mtimeMs: number }> = [];
  for (const dir of projectDirs) {
    try {
      const files = readdirSync(dir.path, { withFileTypes: true });
      const jsonlFiles: Array<{ path: string; mtimeMs: number }> = [];
      for (const file of files) {
        if (
          !file.isFile() ||
          !file.name.endsWith(".jsonl") ||
          file.name.startsWith("agent-")
        ) {
          continue;
        }
        const fullFile = join(dir.path, file.name);
        try {
          jsonlFiles.push({ path: fullFile, mtimeMs: statSync(fullFile).mtimeMs });
        } catch {
          // Ignore disappeared file.
        }
      }
      jsonlFiles.sort((a, b) => b.mtimeMs - a.mtimeMs);
      fileCandidates.push(...jsonlFiles.slice(0, 15));
    } catch {
      // Ignore unreadable project directory.
    }
  }

  fileCandidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const sessions: CollaboratorExternalSession[] = [];
  const seen = new Set<string>();
  for (const candidate of fileCandidates) {
    if (sessions.length >= limit) break;
    const head = readHeadText(candidate.path, CLAUDE_SESSION_HEAD_BYTES);
    if (!head) continue;
    let sessionId: string | null = null;
    let cwd: string | null = null;
    let title: string | null = null;
    for (const line of head.split(/\r?\n/)) {
      const obj = safeJsonParse(line);
      if (!obj) continue;
      if (!sessionId) sessionId = asNonEmptyString(obj.sessionId);
      if (!cwd) cwd = asNonEmptyString(obj.cwd);
      if (!title && obj.type === "user") {
        const msg =
          obj.message && typeof obj.message === "object"
            ? (obj.message as Record<string, unknown>)
            : null;
        const text = msg
          ? typeof msg.content === "string"
            ? msg.content
            : extractTextFromContentArray(msg.content)
          : "";
        if (text.trim()) title = summarizeSessionTitle(text, "Claude Code");
      }
      if (sessionId && cwd && title) break;
    }
    const resolvedId =
      sessionId ||
      candidate.path
        .split(/[\\/]+/)
        .pop()
        ?.replace(/\.jsonl$/, "") ||
      null;
    if (!resolvedId || seen.has(resolvedId)) continue;
    seen.add(resolvedId);
    sessions.push({
      id: resolvedId,
      title: title || `Claude ${resolvedId.slice(0, 8)}`,
      cwd,
      updatedAt: new Date(candidate.mtimeMs).toISOString(),
      source: "local",
    });
  }
  return sessions;
}

type ActiveInvocation = {
  invocationId: string;
  tenantId: string;
  kind: "cli" | "bridge";
  child?: ChildProcess;
  cancelled: boolean;
  bridgeDispatched?: boolean;
  bridgeClaimedInstanceId?: string | null;
  deliveryState: CollaboratorDeliveryState;
  dispatchedAt: string | null;
  syncWaiters: number;
  ackWaiters: number;
  dispatchedAckDelivered: boolean;
  donePromise: Promise<CollaboratorInvocationView>;
  dispatchedPromise: Promise<CollaboratorInvocationView>;
  resolveDispatched?: (view: CollaboratorInvocationView) => void;
  resolveDone?: (view: CollaboratorInvocationView) => void;
  resolveBridge?: (view: CollaboratorInvocationView) => void;
  cancel: () => void | Promise<void>;
};

export class CollaboratorInvoker {
  private readonly env: NodeJS.ProcessEnv;
  private readonly resolveBinary: BinaryResolver;
  private readonly spawnProcess: SpawnProcessFn;
  private readonly supportsAgyStreamJsonProbe: (binaryPath: string) => boolean;
  private readonly agyStreamJsonCache = new Map<string, boolean>();
  private readonly tempDir: string;
  private readonly externalAdapters: ExternalCollaboratorAdapterRegistry;
  private readonly activeRuns = new Map<string, ActiveInvocation>();
  private readonly bridgeHeartbeats = new Map<string, { at: number; iso: string }>();
  private readonly bridgeSessions = new Map<
    string,
    { at: number; sessions: CollaboratorExternalSession[] }
  >();
  private readonly bridgeLeases = new Map<
    string,
    { instanceId: string; startedAtMs: number; lastSeenAt: number }
  >();
  private readonly bridgeWaiters = new Map<string, Set<() => void>>();
  private bridgePollingStopped = false;

  constructor(
    private readonly options: {
      platform: PlatformStore;
      env?: NodeJS.ProcessEnv;
      binaryResolver?: BinaryResolver;
      spawnImpl?: SpawnProcessFn;
      supportsAgyStreamJson?: (binaryPath: string) => boolean;
      tempDir?: string;
      externalAdaptersFile?: string;
      externalAdaptersDataDir?: string;
      externalAdapterRegistry?: ExternalCollaboratorAdapterRegistry;
      onChanged?: () => void;
    },
  ) {
    this.env = options.env ?? buildEnrichedPathEnv();
    this.resolveBinary =
      options.binaryResolver ?? ((bin) => findExecutable(bin, this.env));
    this.spawnProcess =
      options.spawnImpl ??
      ((command, args, opts) => spawn(command, args, opts));
    this.supportsAgyStreamJsonProbe =
      options.supportsAgyStreamJson ??
      ((binaryPath) => detectAgyStreamJsonSupport(binaryPath, this.env));
    this.tempDir = options.tempDir ?? tmpdir();
    this.externalAdapters =
      options.externalAdapterRegistry ??
      new ExternalCollaboratorAdapterRegistry({
        explicitPath: options.externalAdaptersFile,
        dataDir: options.externalAdaptersDataDir,
        env: this.env,
      });
    options.platform.setCollaboratorInvocationHooks?.({
      isSyncWaited: (invocationId) =>
        this.hasSyncCompletionReceiver(this.activeRuns.get(invocationId)),
      onSettled: (row) => {
        const run = this.activeRuns.get(row.invocation_id);
        if (run) {
          this.activeRuns.delete(row.invocation_id);
          const view = toInvocationView(row);
          run.resolveDispatched?.(view);
          run.resolveDone?.(view);
          run.resolveBridge?.(view);
        }
        this.options.onChanged?.();
      },
    });
  }

  private hasSyncCompletionReceiver(run: ActiveInvocation | undefined): boolean {
    if (!run) return false;
    return (
      run.syncWaiters > 0 ||
      (run.ackWaiters > 0 && !run.dispatchedAckDelivered)
    );
  }

  private supportsAgyStreamJson(binaryPath: string): boolean {
    const cached = this.agyStreamJsonCache.get(binaryPath);
    if (cached !== undefined) return cached;
    const supported = this.supportsAgyStreamJsonProbe(binaryPath);
    this.agyStreamJsonCache.set(binaryPath, supported);
    return supported;
  }

  private bridgeOwnerKey(
    tenantId: string,
    ownerPrincipalId: string,
    driver: CollaboratorOutboundDriver,
  ): string {
    return `${tenantId}:owner:${ownerPrincipalId}:${driver}`;
  }

  private bridgeCollaboratorKey(
    tenantId: string,
    collaboratorId: string,
    driver: CollaboratorOutboundDriver,
  ): string {
    return `${tenantId}:col:${collaboratorId}:${driver}`;
  }

  private touchBridgeHeartbeat(
    tenantId: string,
    ownerPrincipalId: string,
    collaboratorId: string | null,
    driver: CollaboratorOutboundDriver,
  ) {
    const key = collaboratorId
      ? this.bridgeCollaboratorKey(tenantId, collaboratorId, driver)
      : this.bridgeOwnerKey(tenantId, ownerPrincipalId, driver);
    const wasOnline = this.isBridgeOnline(
      tenantId,
      ownerPrincipalId,
      collaboratorId,
      driver,
    );
    const now = Date.now();
    this.bridgeHeartbeats.set(key, {
      at: now,
      iso: new Date(now).toISOString(),
    });
    const existingSessions = this.bridgeSessions.get(key);
    if (existingSessions) {
      existingSessions.at = now;
    }
    if (!wasOnline) {
      this.options.onChanged?.();
    }
  }

  private wakeBridgeWaitersForKey(key: string) {
    const waiters = this.bridgeWaiters.get(key);
    if (!waiters || waiters.size === 0) return;
    for (const wake of [...waiters]) {
      wake();
    }
  }

  private evaluateBridgeLease(
    key: string,
    instanceId?: string,
    startedAtMs?: number,
    now = Date.now(),
  ): { accepted: boolean; supersededOldWaiters: boolean } {
    const existing = this.bridgeLeases.get(key);
    const activeLease =
      existing && now - existing.lastSeenAt <= BRIDGE_ONLINE_TTL_MS
        ? existing
        : undefined;
    if (existing && !activeLease) {
      this.bridgeLeases.delete(key);
    }

    const normalizedId = asNonEmptyString(instanceId);
    if (normalizedId) {
      const callerStartedAt =
        typeof startedAtMs === "number" &&
        Number.isFinite(startedAtMs) &&
        startedAtMs > 0
          ? Math.trunc(startedAtMs)
          : now;
      if (!activeLease) {
        this.bridgeLeases.set(key, {
          instanceId: normalizedId,
          startedAtMs: callerStartedAt,
          lastSeenAt: now,
        });
        return { accepted: true, supersededOldWaiters: false };
      }
      if (activeLease.instanceId === normalizedId) {
        activeLease.lastSeenAt = now;
        return { accepted: true, supersededOldWaiters: false };
      }
      if (callerStartedAt >= activeLease.startedAtMs) {
        this.bridgeLeases.set(key, {
          instanceId: normalizedId,
          startedAtMs: callerStartedAt,
          lastSeenAt: now,
        });
        return { accepted: true, supersededOldWaiters: true };
      }
      return { accepted: false, supersededOldWaiters: false };
    }

    if (activeLease) {
      return { accepted: false, supersededOldWaiters: false };
    }
    return { accepted: true, supersededOldWaiters: false };
  }

  private isLeaseOwner(
    key: string,
    instanceId?: string,
    now = Date.now(),
  ): boolean {
    const existing = this.bridgeLeases.get(key);
    if (!existing) return true;
    if (now - existing.lastSeenAt > BRIDGE_ONLINE_TTL_MS) {
      this.bridgeLeases.delete(key);
      return true;
    }
    const normalizedId = asNonEmptyString(instanceId);
    return Boolean(normalizedId && existing.instanceId === normalizedId);
  }

  private notifyBridgeWaiters(
    tenantId: string,
    ownerPrincipalId: string,
    collaboratorId: string | null,
    driver: CollaboratorOutboundDriver,
  ) {
    const keys = [
      this.bridgeOwnerKey(tenantId, ownerPrincipalId, driver),
      ...(collaboratorId
        ? [this.bridgeCollaboratorKey(tenantId, collaboratorId, driver)]
        : []),
    ];
    for (const key of keys) {
      this.wakeBridgeWaitersForKey(key);
    }
  }

  private latestBridgeHeartbeat(
    tenantId: string,
    ownerPrincipalId: string,
    collaboratorId: string | null,
    driver: CollaboratorOutboundDriver,
  ): { at: number; iso: string } | null {
    const colHb = collaboratorId
      ? this.bridgeHeartbeats.get(
          this.bridgeCollaboratorKey(tenantId, collaboratorId, driver),
        )
      : undefined;
    const ownerHb = this.bridgeHeartbeats.get(
      this.bridgeOwnerKey(tenantId, ownerPrincipalId, driver),
    );
    if (colHb && ownerHb) return colHb.at >= ownerHb.at ? colHb : ownerHb;
    return colHb ?? ownerHb ?? null;
  }

  isBridgeOnline(
    tenantId: string,
    ownerPrincipalId: string,
    collaboratorId: string | null,
    driver: CollaboratorOutboundDriver,
    now = Date.now(),
  ): boolean {
    if (!BRIDGE_CAPABLE_DRIVERS.has(driver)) return false;
    const hb = this.latestBridgeHeartbeat(
      tenantId,
      ownerPrincipalId,
      collaboratorId,
      driver,
    );
    if (!hb) return false;
    return now - hb.at <= BRIDGE_ONLINE_TTL_MS;
  }

  bridgeStatus(
    tenantId: string,
    ownerPrincipalId: string,
    collaboratorId: string | null,
    driver: CollaboratorOutboundDriver | null,
  ): CollaboratorBridgeStatus {
    if (!driver) {
      return {
        driver: null,
        supported: false,
        connected: false,
        mode: "unsupported",
        lastHeartbeatAt: null,
      };
    }
    const hb = this.latestBridgeHeartbeat(
      tenantId,
      ownerPrincipalId,
      collaboratorId,
      driver,
    );
    const connected = this.isBridgeOnline(
      tenantId,
      ownerPrincipalId,
      collaboratorId,
      driver,
    );
    if (BRIDGE_CAPABLE_DRIVERS.has(driver)) {
      const hasCli = isLocalCliDriver(driver)
        ? Boolean(this.resolveBinary(CLI_DRIVER_BINARIES[driver]))
        : false;
      return {
        driver,
        supported: connected || hasCli,
        connected,
        mode: connected ? "ui-bridge" : hasCli ? "cli-only" : "unsupported",
        lastHeartbeatAt: hb?.iso ?? null,
      };
    }
    if (driver === "custom") {
      const resolved = this.externalAdapters.resolveForCollaborator(
        collaboratorId ?? undefined,
      );
      return {
        driver,
        supported: resolved.ok,
        connected: false,
        mode: resolved.ok ? "cli-only" : "unsupported",
        lastHeartbeatAt: null,
      };
    }
    if (isLocalCliDriver(driver)) {
      const hasCli = Boolean(this.resolveBinary(CLI_DRIVER_BINARIES[driver]));
      return {
        driver,
        supported: hasCli,
        connected: false,
        mode: hasCli ? "cli-only" : "unsupported",
        lastHeartbeatAt: null,
      };
    }
    return {
      driver,
      supported: false,
      connected: false,
      mode: "unsupported",
      lastHeartbeatAt: null,
    };
  }

  private createRehydratedBridgeRun(
    row: CollaboratorInvocationRow,
    watch: CollaboratorInvocationWatch,
  ): ActiveInvocation {
    let resolveBridge!: (view: CollaboratorInvocationView) => void;
    let resolveDispatched!: (view: CollaboratorInvocationView) => void;
    const donePromise = new Promise<CollaboratorInvocationView>((resolve) => {
      resolveBridge = resolve;
    });
    const dispatchedPromise = new Promise<CollaboratorInvocationView>(
      (resolve) => {
        resolveDispatched = resolve;
      },
    );
    const activeBridgeRun: ActiveInvocation = {
      invocationId: row.invocation_id,
      tenantId: row.tenant_id,
      kind: "bridge",
      cancelled: false,
      bridgeDispatched: true,
      bridgeClaimedInstanceId: null,
      deliveryState: watch.deliveryState,
      dispatchedAt: watch.dispatchedAt,
      syncWaiters: 0,
      ackWaiters: 0,
      dispatchedAckDelivered: true,
      donePromise,
      dispatchedPromise,
      resolveDispatched,
      resolveDone: resolveBridge,
      resolveBridge,
      cancel: async () => {
        if (activeBridgeRun.cancelled) return;
        activeBridgeRun.cancelled = true;
        this.activeRuns.delete(row.invocation_id);
        const cancelledRow =
          await this.options.platform.updateCollaboratorInvocationInternal(
            row.tenant_id,
            row.invocation_id,
            {
              status: "cancelled",
              progressText: "已取消",
              errorMessage: "调用已取消。",
              finishedAt: new Date().toISOString(),
            },
          );
        this.options.onChanged?.();
        const cancelledView = toInvocationView(cancelledRow, watch);
        resolveDispatched(cancelledView);
        resolveBridge(cancelledView);
      },
    };
    resolveDispatched(toInvocationView(row, watch));
    this.activeRuns.set(row.invocation_id, activeBridgeRun);
    return activeBridgeRun;
  }

  private async claimPendingBridgeInvocations(
    rows: CollaboratorInvocationRow[],
    instanceId?: string,
  ): Promise<CollaboratorBridgePollItem[]> {
    // Shutdown may have started while the store was listing pending work.
    if (this.bridgePollingStopped || rows.length === 0) return [];
    const watches = new Map<string, CollaboratorInvocationWatch>();
    if (
      typeof this.options.platform.getCollaboratorInvocationWatchesInternal ===
      "function"
    ) {
      const byTenant = new Map<string, string[]>();
      for (const row of rows) {
        const ids = byTenant.get(row.tenant_id) ?? [];
        ids.push(row.invocation_id);
        byTenant.set(row.tenant_id, ids);
      }
      for (const [tid, ids] of byTenant) {
        const fetched =
          await this.options.platform.getCollaboratorInvocationWatchesInternal(
            tid,
            ids,
          );
        for (const [invId, watch] of fetched) {
          watches.set(`${tid}:${invId}`, watch);
        }
      }
    }
    if (this.bridgePollingStopped) return [];
    const claimKey = asNonEmptyString(instanceId) ?? "__legacy__";
    const claimed: CollaboratorBridgePollItem[] = [];
    for (const row of rows) {
      const watch = watches.get(`${row.tenant_id}:${row.invocation_id}`) ?? null;
      const persistedSessionId =
        watch?.externalSessionId ?? row.external_session_id;
      if (watch?.deliveryState === "dispatched" && persistedSessionId) {
        const run =
          this.activeRuns.get(row.invocation_id) ??
          this.createRehydratedBridgeRun(row, watch);
        if (run.kind !== "bridge" || run.bridgeClaimedInstanceId === claimKey) {
          continue;
        }
        run.bridgeDispatched = true;
        run.deliveryState = "dispatched";
        run.dispatchedAt = watch.dispatchedAt;
        run.bridgeClaimedInstanceId = claimKey;
        claimed.push({
          ...toInvocationView(
            {
              ...row,
              external_session_id: persistedSessionId,
            },
            watch,
          ),
          bridgeAction: "resume_watch",
          watchCheckpoint: watchToCheckpoint(watch),
        });
        continue;
      }
      const run = this.activeRuns.get(row.invocation_id);
      if (!run || run.kind !== "bridge" || run.bridgeDispatched) {
        continue;
      }
      run.bridgeDispatched = true;
      run.bridgeClaimedInstanceId = claimKey;
      claimed.push({
        ...toInvocationView(row, watch),
        bridgeAction: "dispatch",
        watchCheckpoint: null,
      });
    }
    return claimed;
  }

  async pollBridgeResult(
    actor: PlatformActor,
    options: {
      driver?: CollaboratorOutboundDriver;
      waitSeconds?: number;
      instanceId?: string;
      startedAtMs?: number;
    } = {},
  ): Promise<{ invocations: CollaboratorBridgePollItem[]; superseded: boolean }> {
    const driver: CollaboratorOutboundDriver = options.driver ?? "agy";
    const scope = await this.options.platform.resolveCollaboratorBridgeScope(
      actor,
      driver,
    );
    if (this.bridgePollingStopped) {
      return { invocations: [], superseded: false };
    }
    const key = scope.collaboratorId
      ? this.bridgeCollaboratorKey(scope.tenantId, scope.collaboratorId, driver)
      : this.bridgeOwnerKey(scope.tenantId, scope.ownerPrincipalId, driver);
    const instanceId = asNonEmptyString(options.instanceId) ?? undefined;
    const lease = this.evaluateBridgeLease(key, instanceId, options.startedAtMs);
    if (!lease.accepted) {
      return { invocations: [], superseded: true };
    }
    if (lease.supersededOldWaiters) {
      this.wakeBridgeWaitersForKey(key);
    }
    this.touchBridgeHeartbeat(
      scope.tenantId,
      scope.ownerPrincipalId,
      scope.collaboratorId,
      driver,
    );
    const initial = await this.claimPendingBridgeInvocations(
      await this.options.platform.listCollaboratorBridgeInvocations(actor, {
        driver,
        limit: 10,
      }),
      instanceId,
    );
    if (initial.length > 0 || this.bridgePollingStopped) {
      return { invocations: initial, superseded: false };
    }
    const waitSeconds = Math.max(0, Math.min(30, options.waitSeconds ?? 25));
    if (waitSeconds === 0) {
      return { invocations: [], superseded: false };
    }
    await new Promise<void>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = () => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        const set = this.bridgeWaiters.get(key);
        if (set) {
          set.delete(done);
          if (set.size === 0) this.bridgeWaiters.delete(key);
        }
        resolve();
      };
      const set = this.bridgeWaiters.get(key) ?? new Set<() => void>();
      set.add(done);
      this.bridgeWaiters.set(key, set);
      timer = setTimeout(done, waitSeconds * 1000);
      timer.unref?.();
    });
    if (this.bridgePollingStopped) {
      return { invocations: [], superseded: false };
    }
    if (!this.isLeaseOwner(key, instanceId)) {
      return { invocations: [], superseded: true };
    }
    if (instanceId) {
      const currentLease = this.bridgeLeases.get(key);
      if (currentLease && currentLease.instanceId === instanceId) {
        currentLease.lastSeenAt = Date.now();
      }
    }
    this.touchBridgeHeartbeat(
      scope.tenantId,
      scope.ownerPrincipalId,
      scope.collaboratorId,
      driver,
    );
    return {
      invocations: await this.claimPendingBridgeInvocations(
        await this.options.platform.listCollaboratorBridgeInvocations(actor, {
          driver,
          limit: 10,
        }),
        instanceId,
      ),
      superseded: false,
    };
  }

  async pollBridge(
    actor: PlatformActor,
    options: {
      driver?: CollaboratorOutboundDriver;
      waitSeconds?: number;
      instanceId?: string;
      startedAtMs?: number;
    } = {},
  ): Promise<CollaboratorBridgePollItem[]> {
    const result = await this.pollBridgeResult(actor, options);
    return result.invocations;
  }

  async reportBridgeInvocation(
    actor: PlatformActor,
    invocationId: string,
    patch: CollaboratorBridgeReportInput,
  ): Promise<CollaboratorInvocationView> {
    const updated = await this.options.platform.reportCollaboratorBridgeInvocation(
      actor,
      invocationId,
      patch,
    );
    this.touchBridgeHeartbeat(
      updated.tenant_id,
      updated.owner_principal_id,
      updated.collaborator_id,
      updated.driver,
    );
    const watch =
      typeof this.options.platform.getCollaboratorInvocationWatchInternal ===
      "function"
        ? await this.options.platform.getCollaboratorInvocationWatchInternal(
            updated.tenant_id,
            invocationId,
          )
        : null;
    const view = toInvocationView(updated, watch);
    const activeRun = this.activeRuns.get(invocationId);
    if (
      updated.status === "running" &&
      (watch?.deliveryState === "dispatched" || patch.phase === "dispatched")
    ) {
      if (activeRun && activeRun.kind === "bridge") {
        activeRun.deliveryState = "dispatched";
        activeRun.dispatchedAt = watch?.dispatchedAt ?? activeRun.dispatchedAt ?? new Date().toISOString();
        activeRun.dispatchedAckDelivered = true;
        activeRun.resolveDispatched?.(view);
      }
    }
    if (updated.status !== "running") {
      const hadSyncWaiter = this.hasSyncCompletionReceiver(activeRun);
      if (activeRun && activeRun.kind === "bridge") {
        this.activeRuns.delete(invocationId);
        activeRun.resolveDispatched?.(view);
        activeRun.resolveDone?.(view);
        activeRun.resolveBridge?.(view);
      }
      if (updated.status === "completed" || updated.status === "failed") {
        await this.maybeEnqueueWakeup(
          updated.tenant_id,
          invocationId,
          updated.status,
          hadSyncWaiter,
        );
      }
    }
    this.options.onChanged?.();
    return view;
  }

  private async maybeEnqueueWakeup(
    tenantId: string,
    invocationId: string,
    status: CollaboratorInvocationStatus,
    hadSyncWaiter: boolean,
  ): Promise<void> {
    if (
      hadSyncWaiter ||
      (status !== "completed" && status !== "failed") ||
      typeof this.options.platform.enqueueCollaboratorInvocationWakeup !==
        "function"
    ) {
      return;
    }
    try {
      await this.options.platform.enqueueCollaboratorInvocationWakeup(
        tenantId,
        invocationId,
      );
    } catch {
      // Best-effort wakeup enqueue must never fail invocation completion.
    }
  }

  async getBridgeStatusForCollaborator(
    actor: PlatformActor,
    collaboratorId: string,
  ): Promise<CollaboratorBridgeStatus> {
    const collaborator = await this.options.platform.getCollaborator(
      actor,
      collaboratorId,
    );
    return this.bridgeStatus(
      collaborator.tenant_id,
      collaborator.owner_principal_id,
      collaborator.collaborator_id,
      collaborator.outbound_driver,
    );
  }

  async reportBridgeSessions(
    actor: PlatformActor,
    input: CollaboratorBridgeSessionsInput,
    meta: { instanceId?: string; startedAtMs?: number } = {},
  ): Promise<{ ok: true; count: number }> {
    const driver = input.driver ?? "agy";
    const scope = await this.options.platform.resolveCollaboratorBridgeScope(
      actor,
      driver,
    );
    const key = scope.collaboratorId
      ? this.bridgeCollaboratorKey(scope.tenantId, scope.collaboratorId, driver)
      : this.bridgeOwnerKey(scope.tenantId, scope.ownerPrincipalId, driver);
    const lease = this.evaluateBridgeLease(
      key,
      asNonEmptyString(meta.instanceId) ?? undefined,
      meta.startedAtMs,
    );
    if (!lease.accepted) {
      return { ok: true, count: 0 };
    }
    if (lease.supersededOldWaiters) {
      this.wakeBridgeWaitersForKey(key);
    }
    const seen = new Set<string>();
    const sessions: CollaboratorExternalSession[] = [];
    for (const item of input.sessions) {
      const id = asNonEmptyString(item.id);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      sessions.push({
        id,
        title: summarizeSessionTitle(item.title, id.slice(0, 8)),
        cwd: null,
        updatedAt: asNonEmptyString(item.updatedAt ?? null),
        source: "bridge",
        projectId: asNonEmptyString(item.projectId ?? null),
      });
    }
    this.bridgeSessions.set(key, {
      at: Date.now(),
      sessions,
    });
    this.touchBridgeHeartbeat(
      scope.tenantId,
      scope.ownerPrincipalId,
      scope.collaboratorId,
      driver,
    );
    return { ok: true, count: sessions.length };
  }

  private readBridgeSessions(
    tenantId: string,
    ownerPrincipalId: string,
    collaboratorId: string | null,
    driver: CollaboratorOutboundDriver,
    now = Date.now(),
  ): CollaboratorExternalSession[] {
    const colEntry = collaboratorId
      ? this.bridgeSessions.get(
          this.bridgeCollaboratorKey(tenantId, collaboratorId, driver),
        )
      : undefined;
    const ownerEntry = this.bridgeSessions.get(
      this.bridgeOwnerKey(tenantId, ownerPrincipalId, driver),
    );
    const validCol =
      colEntry && now - colEntry.at <= BRIDGE_ONLINE_TTL_MS ? colEntry : undefined;
    const validOwner =
      ownerEntry && now - ownerEntry.at <= BRIDGE_ONLINE_TTL_MS
        ? ownerEntry
        : undefined;
    const picked =
      validCol && validOwner
        ? validCol.at >= validOwner.at
          ? validCol
          : validOwner
        : (validCol ?? validOwner);
    return picked ? picked.sessions : [];
  }

  async listExternalSessions(
    actor: PlatformActor,
    collaboratorId: string,
    options: {
      cwd?: string;
      limit?: number;
      codexHome?: string;
      claudeHome?: string;
    } = {},
  ): Promise<CollaboratorExternalSession[]> {
    const collaborator = await this.options.platform.getCollaborator(
      actor,
      collaboratorId,
    );
    const limit = Math.max(1, Math.min(40, options.limit ?? 30));
    const driver = collaborator.outbound_driver;

    let discovered: CollaboratorExternalSession[] = [];
    if (driver === "codex") {
      discovered = listCodexLocalSessions({
        codexHome: options.codexHome,
        env: this.env,
        limit,
      });
    } else if (driver === "claude-code") {
      discovered = listClaudeLocalSessions({
        claudeHome: options.claudeHome,
        env: this.env,
        limit,
      });
    } else if (driver === "agy") {
      discovered = this.readBridgeSessions(
        collaborator.tenant_id,
        collaborator.owner_principal_id,
        collaborator.collaborator_id,
        driver,
      );
    }

    const invocations = await this.options.platform.listCollaboratorInvocations(
      actor,
      { collaboratorId, limit: 20 },
    );

    const byId = new Map<string, CollaboratorExternalSession>();
    for (const session of discovered) {
      if (!byId.has(session.id)) {
        byId.set(session.id, session);
      }
    }
    for (const row of invocations) {
      const sid = asNonEmptyString(row.external_session_id);
      if (!sid) continue;
      const existing = byId.get(sid);
      const rowUpdatedAt = row.updated_at || row.created_at;
      if (existing) {
        if (!existing.cwd && row.cwd) existing.cwd = row.cwd;
        if (
          rowUpdatedAt &&
          (!existing.updatedAt || rowUpdatedAt > existing.updatedAt)
        ) {
          existing.updatedAt = rowUpdatedAt;
        }
        continue;
      }
      byId.set(sid, {
        id: sid,
        title: summarizeSessionTitle(row.prompt, sid.slice(0, 8)),
        cwd: asNonEmptyString(row.cwd),
        updatedAt: asNonEmptyString(rowUpdatedAt),
        source: "invocation",
      });
    }

    const normalizeCwd = (raw: string | null | undefined) => {
      const trimmed = asNonEmptyString(raw);
      if (!trimmed) return null;
      try {
        return realpathSync(resolve(trimmed));
      } catch {
        return resolve(trimmed);
      }
    };
    const preferredCwd = normalizeCwd(options.cwd);
    const merged = [...byId.values()];
    merged.sort((a, b) => {
      if (preferredCwd) {
        const aMatch = normalizeCwd(a.cwd) === preferredCwd ? 1 : 0;
        const bMatch = normalizeCwd(b.cwd) === preferredCwd ? 1 : 0;
        if (aMatch !== bMatch) return bMatch - aMatch;
      }
      const ta = a.updatedAt ? Date.parse(a.updatedAt) || 0 : 0;
      const tb = b.updatedAt ? Date.parse(b.updatedAt) || 0 : 0;
      if (ta !== tb) return tb - ta;
      return a.id.localeCompare(b.id);
    });
    return merged.slice(0, limit);
  }

  async startDirectInvocation(
    actor: PlatformActor,
    params: {
      collaboratorId: string;
      conversationId?: string;
      prompt: string;
      workingDirectory?: string;
      permissionMode: "inherit" | CollaboratorInvocationPermissionMode;
      resumeSessionId?: string;
      allowedRoots: string[];
      ceilingMode?: CollaboratorInvocationPermissionMode;
    },
  ): Promise<CollaboratorInvocationView> {
    const collaborator = await this.options.platform.getCollaborator(
      actor,
      params.collaboratorId,
    );
    const targetConversationId = params.conversationId ?? collaborator.conversation_id;
    if (targetConversationId !== collaborator.conversation_id) {
      const targetRoom =
        await this.options.platform.getActiveCollaboratorByConversation(
          collaborator.tenant_id,
          targetConversationId,
        );
      if (
        !targetRoom ||
        targetRoom.ownerPrincipalId !== collaborator.owner_principal_id
      ) {
        throw new DomainError("forbidden", "目标协作对话不存在或无权写入。");
      }
    }
    const permissionMode = resolveInvocationPermissionMode(
      params.permissionMode,
      collaborator.outbound_permission_policy,
      params.ceilingMode ?? "full-access",
    );

    const candidateRoots = [...params.allowedRoots];
    if (collaborator.outbound_default_cwd) {
      candidateRoots.push(collaborator.outbound_default_cwd);
    }
    const allowedRoots: string[] = [];
    for (const root of candidateRoots) {
      try {
        const canonical = realpathSync(resolve(root));
        if (!allowedRoots.includes(canonical)) allowedRoots.push(canonical);
      } catch {
        // Ignore nonexistent roots.
      }
    }
    const isInsideAllowed = (targetRealPath: string) =>
      allowedRoots.some(
        (root) => targetRealPath === root || targetRealPath.startsWith(root + sep),
      );
    const validateWorkingDir = (rawDir: string, label: string): string => {
      if (!isAbsolute(rawDir)) {
        throw new DomainError("invalid", `${label}必须是绝对路径。`);
      }
      let canonical: string;
      try {
        canonical = realpathSync(resolve(rawDir));
      } catch {
        throw new DomainError("invalid", `${label}不存在或无法访问：${rawDir}`);
      }
      if (!isInsideAllowed(canonical)) {
        throw new DomainError(
          "forbidden",
          `${label}不在 Morphz 已授权的工作区或默认目录范围内：${rawDir}`,
        );
      }
      return canonical;
    };

    let cwd: string;
    if (params.workingDirectory) {
      cwd = validateWorkingDir(params.workingDirectory, "指定的工作目录");
    } else if (collaborator.outbound_default_cwd) {
      cwd = validateWorkingDir(
        collaborator.outbound_default_cwd,
        "协作者默认工作目录",
      );
    } else if (allowedRoots.length > 0) {
      cwd = allowedRoots[0]!;
    } else {
      throw new DomainError(
        "invalid",
        "当前尚未授权本地工作目录；请先选择项目工作区或在协作者设置中配置默认目录。",
      );
    }

    const extraDirs = allowedRoots.filter((root) => root !== cwd);
    return this.startInvocation(actor, collaborator, {
      conversationId: targetConversationId,
      prompt: params.prompt,
      storedPrompt: params.prompt,
      cwd,
      extraDirs,
      permissionMode,
      taskId: null,
      initiatedByInputId: null,
      resumeSessionId: params.resumeSessionId ?? null,
      waitSeconds: 0,
    });
  }

  driverAvailability(
    driver: CollaboratorOutboundDriver | null,
    collaboratorId?: string | null,
  ): DriverAvailability {
    if (!driver) {
      return {
        driver: "custom",
        available: false,
        binaryName: null,
        binaryPath: null,
        reason: "未配置主动调用驱动",
      };
    }
    if (driver === "custom") {
      const resolved = this.externalAdapters.resolveForCollaborator(
        collaboratorId ?? undefined,
      );
      if (!resolved.ok) {
        return {
          driver,
          available: false,
          binaryName: null,
          binaryPath: null,
          reason: resolved.reason,
        };
      }
      return {
        driver,
        available: true,
        binaryName: resolved.adapterId,
        binaryPath: resolved.command,
        displayName: resolved.displayName,
        reason: `已就绪 (${resolved.displayName})`,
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
      conversationId?: string;
      prompt: string;
      storedPrompt?: string;
      cwd: string;
      extraDirs?: string[];
      permissionMode: CollaboratorInvocationPermissionMode;
      taskId?: string | null;
      initiatedByInputId?: string | null;
      resumeSessionId?: string | null;
      waitSeconds?: number;
      waitMode?: "delivery_ack" | "completion" | "none";
      deliveryAckTimeoutSeconds?: number;
      wakeupOrigin?: Omit<
        CollaboratorInvocationOrigin,
        | "tenantId"
        | "invocationId"
        | "collaboratorId"
        | "initiatedByInputId"
        | "notifyOnComplete"
      >;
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
    let adapter: OutboundDriverAdapter | null = null;
    let resolvedExternalCommand: string | null = null;
    if (collaborator.outbound_driver === "custom") {
      const resolved = this.externalAdapters.resolveForCollaborator(
        collaborator.collaborator_id,
      );
      if (!resolved.ok) {
        throw new DomainError(
          resolved.code === "missing_binding" ? "forbidden" : "invalid",
          resolved.reason,
        );
      }
      adapter = resolved.adapter;
      resolvedExternalCommand = resolved.command;
    } else {
      adapter = resolveCollaboratorDriverAdapter(collaborator.outbound_driver);
    }
    if (!adapter) {
      throw new DomainError(
        "invalid",
        `暂不支持通过 ${driverDisplayName(collaborator.outbound_driver)} 主动调用。`,
      );
    }
    const bridgeOnline =
      BRIDGE_CAPABLE_DRIVERS.has(adapter.id) &&
      this.isBridgeOnline(
        collaborator.tenant_id,
        collaborator.owner_principal_id,
        collaborator.collaborator_id,
        adapter.id,
      );
    const binaryPath = bridgeOnline
      ? null
      : (resolvedExternalCommand ?? this.resolveBinary(adapter.binaryName));
    if (!bridgeOnline && !binaryPath) {
      throw new DomainError(
        "invalid",
        `本机未找到 ${adapter.binaryName} 命令，无法调用 ${collaborator.name}。`,
      );
    }

    const invocationId = `inv_${randomBytes(10).toString("hex")}`;
    const tenantId = collaborator.tenant_id;
    const storedPrompt = params.storedPrompt ?? params.prompt;
    const targetConversationId =
      params.conversationId ?? collaborator.conversation_id;
    const effectiveWaitMode: "delivery_ack" | "completion" | "none" =
      params.waitMode ??
      (params.waitSeconds === 0 ? "none" : "completion");
    const initialSyncWaiters = effectiveWaitMode === "completion" ? 1 : 0;
    const initialAckWaiters = effectiveWaitMode === "delivery_ack" ? 1 : 0;

    if (bridgeOnline) {
      const created = await this.options.platform.createCollaboratorInvocation(
        actor,
        {
          invocationId,
          collaboratorId: collaborator.collaborator_id,
          conversationId: targetConversationId,
          taskId: params.taskId ?? null,
          initiatedByInputId: params.initiatedByInputId ?? null,
          driver: adapter.id,
          prompt: storedPrompt,
          cwd: params.cwd,
          permissionMode: params.permissionMode,
          resumedSessionId: params.resumeSessionId ?? null,
        },
      );
      const initialWatch =
        typeof this.options.platform.upsertCollaboratorInvocationWatchInternal ===
        "function"
          ? await this.options.platform.upsertCollaboratorInvocationWatchInternal(
              tenantId,
              {
                invocationId,
                executionMode: "bridge",
                deliveryState: "queued",
                externalSessionId: params.resumeSessionId ?? null,
              },
            )
          : null;
      if (
        params.wakeupOrigin &&
        params.initiatedByInputId &&
        typeof this.options.platform.recordCollaboratorInvocationOrigin ===
          "function"
      ) {
        await this.options.platform.recordCollaboratorInvocationOrigin({
          tenantId,
          invocationId,
          collaboratorId: collaborator.collaborator_id,
          ...params.wakeupOrigin,
          initiatedByInputId: params.initiatedByInputId,
          notifyOnComplete: true,
        });
      }
      const updated =
        await this.options.platform.updateCollaboratorInvocationInternal(
          tenantId,
          invocationId,
          {
            progressText: "已发送至反重力桌面端，等待执行",
          },
        );
      let resolveBridge!: (view: CollaboratorInvocationView) => void;
      let resolveDispatched!: (view: CollaboratorInvocationView) => void;
      const donePromise = new Promise<CollaboratorInvocationView>((resolve) => {
        resolveBridge = resolve;
      });
      const dispatchedPromise = new Promise<CollaboratorInvocationView>(
        (resolve) => {
          resolveDispatched = resolve;
        },
      );
      const activeBridgeRun: ActiveInvocation = {
        invocationId,
        tenantId,
        kind: "bridge",
        cancelled: false,
        bridgeDispatched: false,
        bridgeClaimedInstanceId: null,
        deliveryState: "queued",
        dispatchedAt: null,
        syncWaiters: initialSyncWaiters,
        ackWaiters: initialAckWaiters,
        dispatchedAckDelivered: false,
        donePromise,
        dispatchedPromise,
        resolveDispatched,
        resolveDone: resolveBridge,
        resolveBridge,
        cancel: async () => {
          if (activeBridgeRun.cancelled) return;
          activeBridgeRun.cancelled = true;
          this.activeRuns.delete(invocationId);
          const cancelledRow =
            await this.options.platform.updateCollaboratorInvocationInternal(
              tenantId,
              invocationId,
              {
                status: "cancelled",
                progressText: "已取消",
                errorMessage: "调用已取消。",
                finishedAt: new Date().toISOString(),
              },
            );
          this.options.onChanged?.();
          const cancelledView = toInvocationView(cancelledRow, initialWatch);
          resolveDispatched(cancelledView);
          resolveBridge(cancelledView);
        },
      };
      this.activeRuns.set(invocationId, activeBridgeRun);
      this.options.onChanged?.();
      this.notifyBridgeWaiters(
        tenantId,
        collaborator.owner_principal_id,
        collaborator.collaborator_id,
        adapter.id,
      );
      if (effectiveWaitMode === "none") {
        return toInvocationView(updated || created, initialWatch);
      }
      if (effectiveWaitMode === "delivery_ack") {
        const ackTimeoutSeconds = Math.max(
          1,
          Math.min(60, params.deliveryAckTimeoutSeconds ?? 15),
        );
        return this.awaitDeliveryAckOrSnapshot(
          tenantId,
          invocationId,
          activeBridgeRun,
          ackTimeoutSeconds,
          true,
        );
      }
      const waitSeconds = Math.max(1, Math.min(150, params.waitSeconds ?? 120));
      return this.awaitRunOrSnapshot(
        tenantId,
        invocationId,
        activeBridgeRun,
        waitSeconds,
        true,
      );
    }

    const tempLogFile =
      adapter.id === "agy"
        ? join(this.tempDir, `morphz-agy-${invocationId}.log`)
        : undefined;
    const useAgyStreamJson =
      adapter.id === "agy" && binaryPath
        ? this.supportsAgyStreamJson(binaryPath)
        : false;

    const launch = adapter.buildInvocation({
      prompt: params.prompt,
      cwd: params.cwd,
      permissionMode: params.permissionMode,
      extraDirs: params.extraDirs ?? [],
      resumeSessionId: params.resumeSessionId ?? null,
      tempLogFile,
      streamJson: useAgyStreamJson,
      collaboratorId: collaborator.collaborator_id,
      invocationId,
      conversationId: targetConversationId,
    });

    await this.options.platform.createCollaboratorInvocation(actor, {
      invocationId,
      collaboratorId: collaborator.collaborator_id,
      conversationId: targetConversationId,
      taskId: params.taskId ?? null,
      initiatedByInputId: params.initiatedByInputId ?? null,
      driver: adapter.id,
      prompt: storedPrompt,
      cwd: params.cwd,
      permissionMode: params.permissionMode,
      resumedSessionId: params.resumeSessionId ?? null,
    });
    let currentCliWatch: CollaboratorInvocationWatch | null =
      typeof this.options.platform.upsertCollaboratorInvocationWatchInternal ===
      "function"
        ? await this.options.platform.upsertCollaboratorInvocationWatchInternal(
            tenantId,
            {
              invocationId,
              executionMode: "cli",
              deliveryState: "queued",
              externalSessionId: params.resumeSessionId ?? null,
            },
          )
        : null;
    if (
      params.wakeupOrigin &&
      params.initiatedByInputId &&
      typeof this.options.platform.recordCollaboratorInvocationOrigin ===
        "function"
    ) {
      await this.options.platform.recordCollaboratorInvocationOrigin({
        tenantId,
        invocationId,
        collaboratorId: collaborator.collaborator_id,
        ...params.wakeupOrigin,
        initiatedByInputId: params.initiatedByInputId,
        notifyOnComplete: true,
      });
    }
    this.options.onChanged?.();

    const child = this.spawnProcess(binaryPath!, launch.args, {
      cwd: params.cwd,
      env: launch.env ? { ...this.env, ...launch.env } : { ...this.env },
      stdio: ["pipe", "pipe", "pipe"],
      detached: false,
    });

    if (child.stdin) {
      child.stdin.on("error", () => {
        // Ignore EPIPE when the child exits before stdin finishes writing.
      });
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

    let resolveDispatched!: (view: CollaboratorInvocationView) => void;
    const dispatchedPromise = new Promise<CollaboratorInvocationView>(
      (resolve) => {
        resolveDispatched = resolve;
      },
    );

    const activeRun: ActiveInvocation = {
      invocationId,
      tenantId,
      kind: "cli",
      child,
      cancelled: false,
      deliveryState: "queued",
      dispatchedAt: null,
      syncWaiters: initialSyncWaiters,
      ackWaiters: initialAckWaiters,
      dispatchedAckDelivered: false,
      donePromise: undefined as unknown as Promise<CollaboratorInvocationView>,
      dispatchedPromise,
      resolveDispatched,
      cancel: () => {
        activeRun.cancelled = true;
        try {
          child.kill("SIGTERM");
          const killTimer = setTimeout(() => {
            if (child.exitCode === null && child.signalCode === null) {
              try {
                child.kill("SIGKILL");
              } catch {
                // Ignore if already exited.
              }
            }
          }, 3000);
          killTimer.unref?.();
          child.once("close", () => clearTimeout(killTimer));
        } catch {
          // Ignore kill failures if process already exited.
        }
      },
    };

    activeRun.donePromise = new Promise<CollaboratorInvocationView>((resolve) => {
      activeRun.resolveDone = resolve;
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
          : !spawnErr && !state.isError && exitCode === 0
            ? "completed"
            : "failed";
        const errorMessage =
          status === "cancelled"
            ? "调用已取消。"
            : status === "failed"
              ? spawnErr?.message ||
                state.errorText ||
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
        const hadSyncWaiter = this.hasSyncCompletionReceiver(activeRun);
        this.activeRuns.delete(invocationId);
        const finalRow =
          await this.options.platform.getCollaboratorInvocationInternal(
            tenantId,
            invocationId,
          );
        if (
          currentCliWatch &&
          activeRun.deliveryState === "queued" &&
          status === "failed" &&
          typeof this.options.platform.upsertCollaboratorInvocationWatchInternal ===
            "function"
        ) {
          currentCliWatch =
            await this.options.platform.upsertCollaboratorInvocationWatchInternal(
              tenantId,
              {
                invocationId,
                executionMode: "cli",
                deliveryState: "failed",
                lastObservedAt: new Date().toISOString(),
              },
            ).catch(() => currentCliWatch);
        }
        if (finalRow.status === "completed" || finalRow.status === "failed") {
          await this.maybeEnqueueWakeup(
            tenantId,
            invocationId,
            finalRow.status,
            hadSyncWaiter,
          );
        }
        const finalView = toInvocationView(finalRow, currentCliWatch);
        activeRun.resolveDispatched?.(finalView);
        resolve(finalView);
      };

      child.once("spawn", () => {
        if (settled || activeRun.deliveryState === "dispatched") return;
        const dispatchedAt = new Date().toISOString();
        activeRun.deliveryState = "dispatched";
        activeRun.dispatchedAt = dispatchedAt;
        void (async () => {
          if (
            typeof this.options.platform.upsertCollaboratorInvocationWatchInternal ===
            "function"
          ) {
            currentCliWatch =
              await this.options.platform.upsertCollaboratorInvocationWatchInternal(
                tenantId,
                {
                  invocationId,
                  executionMode: "cli",
                  deliveryState: "dispatched",
                  dispatchedAt,
                  externalSessionId: state.externalSessionId,
                  lastObservedAt: dispatchedAt,
                },
              ).catch(() => currentCliWatch);
          }
          const row = await this.options.platform
            .getCollaboratorInvocationInternal(tenantId, invocationId)
            .catch(() => null);
          if (!settled && row && row.status === "running") {
            activeRun.dispatchedAckDelivered = true;
            activeRun.resolveDispatched?.(
              toInvocationView(row, currentCliWatch),
            );
          }
        })();
      });
      child.once("error", (err) => {
        void finish(null, err);
      });
      child.once("close", (code) => {
        void finish(code);
      });
    });

    this.activeRuns.set(invocationId, activeRun);

    if (effectiveWaitMode === "none") {
      const row =
        await this.options.platform.getCollaboratorInvocationInternal(
          tenantId,
          invocationId,
        );
      return toInvocationView(row, currentCliWatch);
    }

    if (effectiveWaitMode === "delivery_ack") {
      const ackTimeoutSeconds = Math.max(
        1,
        Math.min(60, params.deliveryAckTimeoutSeconds ?? 15),
      );
      return this.awaitDeliveryAckOrSnapshot(
        tenantId,
        invocationId,
        activeRun,
        ackTimeoutSeconds,
        true,
      );
    }

    const waitSeconds = Math.max(1, Math.min(150, params.waitSeconds ?? 120));
    return this.awaitRunOrSnapshot(
      tenantId,
      invocationId,
      activeRun,
      waitSeconds,
      true,
    );
  }

  private async awaitDeliveryAckOrSnapshot(
    tenantId: string,
    invocationId: string,
    activeRun: ActiveInvocation,
    ackTimeoutSeconds: number,
    alreadyCounted = false,
  ): Promise<CollaboratorInvocationView> {
    if (!alreadyCounted) {
      activeRun.ackWaiters += 1;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutMarker = Symbol("ack-timeout");
    try {
      const winner = await Promise.race([
        activeRun.donePromise,
        activeRun.dispatchedPromise,
        new Promise<typeof timeoutMarker>((resolve) => {
          timer = setTimeout(
            () => resolve(timeoutMarker),
            ackTimeoutSeconds * 1000,
          );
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
      const watch =
        typeof this.options.platform.getCollaboratorInvocationWatchInternal ===
        "function"
          ? await this.options.platform.getCollaboratorInvocationWatchInternal(
              tenantId,
              invocationId,
            )
          : null;
      return toInvocationView(row, watch);
    } finally {
      activeRun.ackWaiters = Math.max(0, activeRun.ackWaiters - 1);
      if (timer) clearTimeout(timer);
    }
  }

  private async awaitRunOrSnapshot(
    tenantId: string,
    invocationId: string,
    activeRun: ActiveInvocation,
    waitSeconds: number,
    alreadyCounted = false,
  ): Promise<CollaboratorInvocationView> {
    if (!alreadyCounted) {
      activeRun.syncWaiters += 1;
    }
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
      activeRun.syncWaiters = Math.max(0, activeRun.syncWaiters - 1);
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
      await activeRun.cancel();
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

  /** Release idle HTTP requests while in-flight reports can still finish. */
  stopBridgePolling() {
    this.bridgePollingStopped = true;
    for (const waiters of this.bridgeWaiters.values()) {
      for (const wake of [...waiters]) {
        wake();
      }
    }
    this.bridgeWaiters.clear();
  }

  dispose() {
    this.stopBridgePolling();
    for (const run of this.activeRuns.values()) {
      if (run.kind === "cli") {
        void run.cancel();
      } else {
        const stoppedView: CollaboratorInvocationView = {
          id: run.invocationId,
          tenantId: run.tenantId,
          ownerPrincipalId: "",
          collaboratorId: "",
          conversationId: "",
          taskId: null,
          initiatedByInputId: null,
          driver: "agy",
          status: "failed",
          prompt: "",
          cwd: "",
          permissionMode: "workspace-write",
          externalSessionId: null,
          resumedSessionId: null,
          outputText: null,
          progressText: "服务已停止",
          errorMessage: "服务已停止。",
          exitCode: null,
          startedAt: new Date().toISOString(),
          finishedAt: new Date().toISOString(),
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
        run.resolveDispatched?.(stoppedView);
        run.resolveBridge?.(stoppedView);
      }
    }
  }
}
