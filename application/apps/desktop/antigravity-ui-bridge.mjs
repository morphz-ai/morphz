import { randomUUID } from "node:crypto";
import { execFile as execFileCb } from "node:child_process";
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join, win32 } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_SEND_COMMAND_TIMEOUT_MS = 60 * 1000;
const DEFAULT_IDLE_START_TIMEOUT_MS = 2 * 60 * 1000;
const DEFAULT_FAST_POLL_INTERVAL_MS = 1000;
const DEFAULT_STEADY_POLL_INTERVAL_MS = 2500;
const DEFAULT_FAST_POLL_WINDOW_MS = 30_000;
const DEFAULT_PROGRESS_REPORT_INTERVAL_MS = 3000;
const DEFAULT_HEARTBEAT_REPORT_INTERVAL_MS = 60_000;
const DEFAULT_TERMINAL_RETRY_MAX_MS = 5 * 60 * 1000;
const MAX_TRANSCRIPT_TAIL_BYTES = 256 * 1024;
const SESSION_SYNC_INTERVAL_MS = 60_000;
const DEFAULT_PARENT_CHECK_INTERVAL_MS = 2000;
const DEFAULT_LS_FAILURE_EXIT_THRESHOLD = 3;
const DEFAULT_INITIAL_LS_FAILURE_EXIT_THRESHOLD = 10;

function buildBridgeHeaders(instanceId, startedAtMs) {
  const id = trimOrNull(instanceId);
  if (!id) return {};
  const headers = {
    "X-Morphz-Bridge-Instance": id,
  };
  if (typeof startedAtMs === "number" && Number.isFinite(startedAtMs) && startedAtMs > 0) {
    headers["X-Morphz-Bridge-Started-At"] = String(Math.trunc(startedAtMs));
  }
  return headers;
}

function trimOrNull(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export function defaultMorphzDataDirs(
  home = homedir(),
  platform = process.platform,
  env = process.env,
) {
  const dirs = [];
  const checkAbs = platform === "win32" ? win32.isAbsolute : isAbsolute;
  const pathJoin = platform === "win32" ? win32.join : join;
  const envSelected = trimOrNull(env.MORPHZ_APP_DATA_DIR) || trimOrNull(env.MORPHZWORK_DATA_DIR);
  if (envSelected && checkAbs(envSelected)) {
    dirs.push(envSelected, pathJoin(envSelected, "center"));
  }
  if (platform === "darwin") {
    const appSupport = join(home, "Library", "Application Support");
    dirs.push(
      join(appSupport, "Morphz", "center"),
      join(appSupport, "Morphz", "application"),
      join(appSupport, "MorphzWork-development", "center"),
      join(appSupport, "Morphz-development", "center"),
      join(appSupport, "MorphzWork", "center"),
      join(appSupport, "MorphzWork"),
    );
  } else if (platform === "win32") {
    const roots = [
      trimOrNull(env.LOCALAPPDATA),
      trimOrNull(env.APPDATA) || pathJoin(home, "AppData", "Roaming"),
    ].filter(Boolean);
    for (const root of new Set(roots)) {
      dirs.push(
        pathJoin(root, "Morphz", "center"),
        pathJoin(root, "Morphz", "application"),
        pathJoin(root, "MorphzWork-development", "center"),
        pathJoin(root, "MorphzWork", "center"),
        pathJoin(root, "MorphzWork"),
      );
    }
  } else {
    const xdg = trimOrNull(env.XDG_DATA_HOME) || join(home, ".local", "share");
    dirs.push(
      join(xdg, "morphz", "center"),
      join(xdg, "morphz", "application"),
      join(xdg, "morphzwork-development", "center"),
      join(xdg, "morphz-work", "center"),
      join(xdg, "morphzwork"),
      join(xdg, "morphz-work"),
    );
  }
  return [...new Set(dirs)];
}

export function discoverMorphzUrl(env = process.env, options = {}) {
  const fromEnv = trimOrNull(env.MORPHZ_URL);
  if (fromEnv) {
    return fromEnv.replace(/\/+$/, "");
  }
  const dirs =
    options.dataDirs ||
    defaultMorphzDataDirs(options.homeDir || homedir(), options.platform || process.platform, env);
  const checkPid = options.checkPid !== false;
  const pidAlive = options.isProcessAlive || isProcessAlive;
  const candidates = [];

  for (let index = 0; index < dirs.length; index += 1) {
    const dir = dirs[index];
    const file = join(dir, "local-api.json");
    if (!existsSync(file)) continue;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8"));
      let candidateUrl = trimOrNull(parsed?.url);
      if (!candidateUrl) {
        const port = Number(parsed?.port);
        if (Number.isInteger(port) && port > 0 && port <= 65535) {
          const host = trimOrNull(parsed?.host) || "127.0.0.1";
          candidateUrl = `http://${host}:${port}`;
        }
      }
      if (!candidateUrl) continue;
      let parsedUrl;
      try {
        parsedUrl = new URL(candidateUrl);
      } catch {
        continue;
      }
      if (
        parsedUrl.protocol !== "http:" ||
        (parsedUrl.hostname !== "127.0.0.1" && parsedUrl.hostname !== "localhost")
      ) {
        continue;
      }
      if (checkPid && Number.isInteger(parsed?.pid) && parsed.pid > 0) {
        if (!pidAlive(parsed.pid)) continue;
      }
      const startedAtMs =
        typeof parsed?.startedAt === "string" && parsed.startedAt
          ? Date.parse(parsed.startedAt) || 0
          : 0;
      candidates.push({
        url: candidateUrl.replace(/\/+$/, ""),
        startedAtMs,
        index,
      });
    } catch {
      // Ignore malformed/partial local-api.json files and keep probing.
    }
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => b.startedAtMs - a.startedAtMs || a.index - b.index);
  return candidates[0].url;
}

function findAgentApi(env = process.env, homeDir = homedir()) {
  const dirs = (env.PATH || "").split(delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = join(dir, "agentapi");
    if (existsSync(candidate)) return candidate;
  }
  const defaultBin = join(homeDir, ".gemini", "antigravity", "bin", "agentapi");
  if (existsSync(defaultBin)) return defaultBin;
  return null;
}

function defaultExecCommand(file, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFileCb(
      file,
      args,
      {
        cwd: opts.cwd,
        env: opts.env,
        timeout: opts.timeout ?? DEFAULT_SEND_COMMAND_TIMEOUT_MS,
        maxBuffer: 10 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        if (err) {
          const msg = (stderr || stdout || err.message || "agentapi 执行失败").trim();
          reject(new Error(msg));
          return;
        }
        resolve({ stdout: stdout || "", stderr: stderr || "" });
      },
    );
  });
}

function normalizeLsOrigin(lsAddress) {
  const raw = trimOrNull(lsAddress);
  if (!raw) return null;
  if (raw.startsWith("http://") || raw.startsWith("https://")) {
    return raw.replace(/\/+$/, "");
  }
  return `http://${raw.replace(/\/+$/, "")}`;
}

async function callConversationService(
  fetchImpl,
  lsAddress,
  csrfToken,
  method,
  body,
) {
  const origin = normalizeLsOrigin(lsAddress);
  if (!origin || !csrfToken) {
    throw new Error("缺少 ANTIGRAVITY_LS_ADDRESS 或 ANTIGRAVITY_CSRF_TOKEN。");
  }
  const res = await fetchImpl(`${origin}/product.v1.ConversationService/${method}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Connect-Protocol-Version": "1",
      "x-antigravity-csrf-token": csrfToken,
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`ConversationService/${method} 失败 (${res.status}): ${text || res.statusText}`);
  }
  return res.json();
}

export function extractConversationIdFromOutput(text) {
  const trimmed = trimOrNull(text);
  if (!trimmed) return null;
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed);
      const id =
        trimOrNull(parsed?.response?.conversationId) ||
        trimOrNull(parsed?.response?.conversation?.id) ||
        trimOrNull(parsed?.response?.id) ||
        trimOrNull(parsed?.conversationId) ||
        trimOrNull(parsed?.conversation?.id) ||
        trimOrNull(parsed?.id);
      if (id) return id;
    } catch {
      // Fall through to regex extraction.
    }
  }
  const uuidMatch =
    /\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i.exec(
      trimmed,
    );
  if (uuidMatch) return uuidMatch[1];
  const lineToken = trimmed.split(/\s+/)[0];
  return lineToken || null;
}

export function extractDirectReplyText(text) {
  const trimmed = trimOrNull(text);
  if (!trimmed) return null;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(trimmed)) {
    return null;
  }
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return null;
      }
    } catch {
      // Not valid JSON; treat as regular text output.
    }
  }
  return trimmed;
}

function resolveTranscriptPath(conversationId, options = {}) {
  const cid = trimOrNull(conversationId);
  if (!cid) return null;
  const brainRoot =
    options.brainDir ||
    join(options.homeDir || homedir(), ".gemini", "antigravity", "brain");
  return join(brainRoot, cid, ".system_generated", "logs", "transcript.jsonl");
}

function readTranscriptSnapshot(fullPath, afterByteOffset = null) {
  if (!fullPath || !existsSync(fullPath)) {
    return { byteLength: 0, lines: [] };
  }
  let fd;
  try {
    fd = openSync(fullPath, "r");
    const size = fstatSync(fd).size;
    if (size <= 0) return { byteLength: 0, lines: [] };
    const floorOffset =
      typeof afterByteOffset === "number" && afterByteOffset > 0
        ? Math.min(afterByteOffset, size)
        : 0;
    if (typeof afterByteOffset === "number" && size <= floorOffset) {
      return { byteLength: size, lines: [] };
    }
    const available = size - floorOffset;
    const readBytes = Math.min(available, MAX_TRANSCRIPT_TAIL_BYTES);
    const startOffset = size - readBytes;
    const buf = Buffer.allocUnsafe(readBytes);
    const actual = readSync(fd, buf, 0, readBytes, startOffset);
    const rawText = buf.subarray(0, actual).toString("utf8");
    const lines = rawText.split(/\r?\n/);
    if (startOffset > floorOffset && lines.length > 0) {
      // Drop potentially truncated partial first line when tailing a large file.
      lines.shift();
    }
    return { byteLength: size, lines };
  } catch {
    return { byteLength: 0, lines: [] };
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

function readTranscriptBaseline(conversationId, options = {}) {
  const fullPath = resolveTranscriptPath(conversationId, options);
  const snap = readTranscriptSnapshot(fullPath, null);
  let maxStepIndex = null;
  for (let i = snap.lines.length - 1; i >= 0; i -= 1) {
    const line = trimOrNull(snap.lines[i]);
    if (!line) continue;
    try {
      const parsed = JSON.parse(line);
      if (typeof parsed?.step_index === "number" && Number.isFinite(parsed.step_index)) {
        maxStepIndex =
          maxStepIndex === null ? parsed.step_index : Math.max(maxStepIndex, parsed.step_index);
      }
    } catch {
      continue;
    }
  }
  return { byteLength: snap.byteLength, maxStepIndex };
}

function extractPromptSnippet(prompt) {
  const firstLine = (prompt || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  if (!firstLine) return null;
  return firstLine.slice(0, 64);
}

function readTranscriptTurnOutcome(conversationId, options = {}) {
  const fullPath = resolveTranscriptPath(conversationId, options);
  const afterByteOffset =
    typeof options.afterByteOffset === "number" ? options.afterByteOffset : null;
  const afterStepIndex =
    typeof options.afterStepIndex === "number" ? options.afterStepIndex : null;
  const promptSnippet = trimOrNull(options.promptSnippet);
  const snap = readTranscriptSnapshot(fullPath, afterByteOffset);
  const advanced =
    afterByteOffset !== null ? snap.byteLength > afterByteOffset : snap.lines.length > 0;
  const parsedEntries = [];
  for (let i = 0; i < snap.lines.length; i += 1) {
    const line = trimOrNull(snap.lines[i]);
    if (!line) continue;
    try {
      parsedEntries.push(JSON.parse(line));
    } catch {
      continue;
    }
  }

  let effectiveAfterStep = afterStepIndex;
  let nextUserStep = null;
  if (promptSnippet) {
    let matchedUserStep = null;
    let matchedEntryIndex = -1;
    for (let i = parsedEntries.length - 1; i >= 0; i -= 1) {
      const entry = parsedEntries[i];
      if (entry?.type !== "USER_INPUT") continue;
      if (
        afterStepIndex !== null &&
        typeof entry?.step_index === "number" &&
        entry.step_index <= afterStepIndex
      ) {
        continue;
      }
      const content = typeof entry?.content === "string" ? entry.content : "";
      if (content.includes(promptSnippet)) {
        if (typeof entry?.step_index === "number" && Number.isFinite(entry.step_index)) {
          matchedUserStep = entry.step_index;
          matchedEntryIndex = i;
          break;
        }
      }
    }
    if (matchedUserStep !== null) {
      effectiveAfterStep = matchedUserStep;
      for (let i = matchedEntryIndex + 1; i < parsedEntries.length; i += 1) {
        const entry = parsedEntries[i];
        if (
          entry?.type === "USER_INPUT" &&
          typeof entry?.step_index === "number" &&
          Number.isFinite(entry.step_index) &&
          entry.step_index > matchedUserStep
        ) {
          nextUserStep = entry.step_index;
          break;
        }
      }
    }
  }

  let fallbackReply = null;
  let sawError = false;
  for (let i = parsedEntries.length - 1; i >= 0; i -= 1) {
    const parsed = parsedEntries[i];
    if (
      effectiveAfterStep !== null &&
      typeof parsed?.step_index === "number" &&
      parsed.step_index <= effectiveAfterStep
    ) {
      continue;
    }
    if (
      nextUserStep !== null &&
      typeof parsed?.step_index === "number" &&
      parsed.step_index >= nextUserStep
    ) {
      continue;
    }
    if (parsed?.type !== "PLANNER_RESPONSE") continue;
    const status = typeof parsed?.status === "string" ? parsed.status.toUpperCase() : "";
    if (status === "ERROR" || status === "FAILED" || status === "CANCELLED") {
      if (!fallbackReply) sawError = true;
      continue;
    }
    const content = trimOrNull(parsed?.content);
    if (!content) continue;
    const hasToolCalls =
      Array.isArray(parsed?.tool_calls) && parsed.tool_calls.length > 0;
    if (!hasToolCalls) {
      return { reply: content, failed: false, advanced: true };
    }
    if (!fallbackReply) {
      fallbackReply = content;
    }
  }
  if (fallbackReply) {
    return { reply: fallbackReply, failed: false, advanced: true };
  }
  return { reply: null, failed: sawError, advanced };
}

export function readTranscriptLastReply(conversationId, options = {}) {
  return readTranscriptTurnOutcome(conversationId, options).reply;
}

function buildConversationTitle(prompt) {
  const firstLine = (prompt || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  return (firstLine || "Morphz 协作对话").slice(0, 60);
}

function formatBridgePrompt(invocation) {
  if (invocation.resumedSessionId || !invocation.cwd) {
    return invocation.prompt;
  }
  return `[工作目录: ${invocation.cwd}]\n\n${invocation.prompt}`;
}

function sleep(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function sendToAntigravityUi(
  invocation,
  env = process.env,
  deps = {},
) {
  const fetchImpl = deps.fetchImpl || globalThis.fetch;
  const execAgentApi =
    deps.execAgentApi ||
    ((args, cwd) => {
      const bin = deps.agentApiBin || findAgentApi(env);
      if (!bin) {
        return Promise.reject(new Error("当前环境未找到 agentapi 命令。"));
      }
      return defaultExecCommand(bin, args, {
        cwd,
        env,
        timeout: deps.sendTimeoutMs ?? DEFAULT_SEND_COMMAND_TIMEOUT_MS,
      });
    });
  const hasAgentApi = Boolean(deps.execAgentApi || deps.agentApiBin || findAgentApi(env));
  const lsAddress = trimOrNull(env.ANTIGRAVITY_LS_ADDRESS);
  const csrfToken = trimOrNull(env.ANTIGRAVITY_CSRF_TOKEN);
  const hasLs = Boolean(lsAddress && csrfToken);

  if (!hasAgentApi && !hasLs) {
    throw new Error(
      "未检测到 Antigravity Sidecar 环境（缺少 agentapi 与 ANTIGRAVITY_LS_ADDRESS）。",
    );
  }

  let conversationId = trimOrNull(invocation.resumedSessionId);
  const isResumed = Boolean(conversationId);
  let directOutput = null;
  let lastSummary = null;
  let beforeUpdateTime = null;
  let beforeSummary = null;
  let beforeTranscript = isResumed
    ? readTranscriptBaseline(conversationId, {
        brainDir: deps.brainDir,
        homeDir: deps.homeDir,
      })
    : null;
  const effectivePrompt = formatBridgePrompt(invocation);
  const promptSnippet = extractPromptSnippet(invocation.prompt);
  const title = buildConversationTitle(invocation.prompt);

  if (hasAgentApi) {
    if (!conversationId) {
      const created = await execAgentApi(
        ["new-conversation", `--title=${title}`, "--", effectivePrompt],
        invocation.cwd,
      );
      conversationId = extractConversationIdFromOutput(created?.stdout);
      if (!conversationId) {
        throw new Error("agentapi new-conversation 未返回会话 ID。");
      }
      directOutput = extractDirectReplyText(created?.stdout);
      beforeTranscript = { byteLength: 0, maxStepIndex: null };
    } else {
      if (hasLs) {
        try {
          const before = await callConversationService(
            fetchImpl,
            lsAddress,
            csrfToken,
            "GetConversation",
            { conversationId },
          );
          beforeUpdateTime = trimOrNull(before?.state?.updateTime);
          beforeSummary = trimOrNull(before?.state?.summary);
        } catch {
          // Best-effort snapshot before sending follow-up message.
        }
      }
      let sent;
      try {
        sent = await execAgentApi(
          ["send-message", "--as-user", "--", conversationId, effectivePrompt],
          invocation.cwd,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const isTransportFailure =
          /connection refused|econnrefused|unavailable|deadline exceeded|rpc error|transport:/i.test(
            msg,
          );
        if (/as-user|sidecar/i.test(msg) && !isTransportFailure) {
          sent = await execAgentApi(
            ["send-message", "--", conversationId, effectivePrompt],
            invocation.cwd,
          );
        } else {
          throw err;
        }
      }
      directOutput = extractDirectReplyText(sent?.stdout);
    }
  } else {
    if (conversationId) {
      throw new Error("当前环境缺少 agentapi 命令，无法向已有 Antigravity 会话续发消息。");
    }
    const created = await callConversationService(
      fetchImpl,
      lsAddress,
      csrfToken,
      "CreateConversation",
      {
        title,
        prompt: [{ text: effectivePrompt }],
      },
    );
    conversationId = trimOrNull(created?.conversation?.id);
    lastSummary = trimOrNull(created?.conversation?.state?.summary);
    if (!conversationId) {
      throw new Error("CreateConversation 未返回有效的会话 ID。");
    }
    beforeTranscript = { byteLength: 0, maxStepIndex: null };
  }

  return {
    externalSessionId: conversationId,
    isResumed,
    directOutput,
    initialSummary: lastSummary,
    beforeUpdateTime,
    beforeSummary,
    beforeTranscript,
    promptSnippet,
  };
}

export async function watchAntigravityTurn(
  target,
  env = process.env,
  deps = {},
) {
  const fetchImpl = deps.fetchImpl || globalThis.fetch;
  const lsAddress = trimOrNull(env.ANTIGRAVITY_LS_ADDRESS);
  const csrfToken = trimOrNull(env.ANTIGRAVITY_CSRF_TOKEN);
  const hasLs = Boolean(lsAddress && csrfToken);

  const conversationId = trimOrNull(target.externalSessionId);
  const isResumed = Boolean(target.isResumed);
  const directOutput = target.directOutput ?? null;
  let lastSummary = trimOrNull(target.initialSummary);
  let beforeUpdateTime = trimOrNull(target.beforeUpdateTime);
  const beforeSummary = trimOrNull(target.beforeSummary);
  const beforeTranscript = target.beforeTranscript ?? null;
  const promptSnippet = trimOrNull(target.promptSnippet);

  if (hasLs && conversationId) {
    const startedAt = Date.now();
    const hardTimeoutMs =
      typeof deps.pollTimeoutMs === "number" && Number.isFinite(deps.pollTimeoutMs)
        ? deps.pollTimeoutMs
        : null;
    const idleStartTimeoutMs =
      deps.idleStartTimeoutMs ?? hardTimeoutMs ?? DEFAULT_IDLE_START_TIMEOUT_MS;
    const progressIntervalMs =
      deps.progressReportIntervalMs ?? DEFAULT_PROGRESS_REPORT_INTERVAL_MS;
    const heartbeatIntervalMs =
      deps.heartbeatReportIntervalMs ?? DEFAULT_HEARTBEAT_REPORT_INTERVAL_MS;
    let sawActiveState = false;
    let lastReportAt = 0;
    let lastReportedKey = "";
    let settled = false;

    while (true) {
      if (deps.signal?.aborted) {
        throw new Error("已取消等待 Antigravity 桌面端执行。");
      }
      const now = Date.now();
      if (hardTimeoutMs !== null && now - startedAt >= hardTimeoutMs) {
        break;
      }
      const info = await callConversationService(
        fetchImpl,
        lsAddress,
        csrfToken,
        "GetConversation",
        { conversationId },
      );
      const runState = trimOrNull(info?.state?.runState);
      const updateTime = trimOrNull(info?.state?.updateTime);
      const summary = trimOrNull(info?.state?.summary);
      if (summary) lastSummary = summary;
      const activityAt = new Date().toISOString();

      if (runState === "RUN_STATE_IDLE") {
        const transcriptOutcome =
          beforeTranscript !== null
            ? readTranscriptTurnOutcome(conversationId, {
                brainDir: deps.brainDir,
                homeDir: deps.homeDir,
                afterStepIndex: beforeTranscript.maxStepIndex,
                afterByteOffset: beforeTranscript.byteLength,
                promptSnippet,
              })
            : { advanced: false, reply: null, failed: false };
        if (
          beforeUpdateTime &&
          updateTime === beforeUpdateTime &&
          !transcriptOutcome.advanced &&
          !sawActiveState
        ) {
          if (Date.now() - startedAt >= idleStartTimeoutMs) {
            throw new Error("Antigravity 桌面端未接起该消息，请确认会话状态。");
          }
        } else {
          settled = true;
          break;
        }
      } else {
        sawActiveState = true;
        beforeUpdateTime = null;
      }

      const progressText =
        runState === "RUN_STATE_CANCELLING"
          ? "Antigravity 会话正在取消"
          : summary
            ? summary.slice(0, 120)
            : sawActiveState
              ? "Antigravity 桌面端正在执行"
              : "已送达 Antigravity 桌面端，等待开始";
      const reportKey = `${runState ?? ""}:${progressText}`;
      const elapsedSinceReport = Date.now() - lastReportAt;
      const shouldReport =
        lastReportAt === 0 ||
        (reportKey !== lastReportedKey && elapsedSinceReport >= progressIntervalMs) ||
        elapsedSinceReport >= heartbeatIntervalMs;
      if (shouldReport && deps.onProgress) {
        lastReportAt = Date.now();
        lastReportedKey = reportKey;
        const progressReply = await deps.onProgress({
          externalSessionId: conversationId,
          progressText,
          watchCheckpoint: {
            runState,
            lastActivityAt: activityAt,
          },
        });
        if (progressReply?.stop) {
          return {
            externalSessionId: conversationId,
            outputText: null,
            stoppedRemotely: true,
          };
        }
      }

      const intervalMs =
        typeof deps.pollIntervalMs === "number"
          ? deps.pollIntervalMs
          : Date.now() - startedAt < DEFAULT_FAST_POLL_WINDOW_MS
            ? DEFAULT_FAST_POLL_INTERVAL_MS
            : DEFAULT_STEADY_POLL_INTERVAL_MS;
      await sleep(intervalMs > 0 ? intervalMs : 1, deps.signal);
    }
    if (deps.signal?.aborted) {
      throw new Error("已取消等待 Antigravity 桌面端执行。");
    }
    if (!settled) {
      throw new Error("等待 Antigravity 桌面端执行超时。");
    }
  }

  let transcriptReply = null;
  if (conversationId) {
    if (isResumed && hasLs && beforeTranscript) {
      const outcome = readTranscriptTurnOutcome(conversationId, {
        brainDir: deps.brainDir,
        homeDir: deps.homeDir,
        afterStepIndex: beforeTranscript.maxStepIndex,
        afterByteOffset: beforeTranscript.byteLength,
        promptSnippet,
      });
      if (!directOutput && outcome.failed) {
        throw new Error("Antigravity 桌面端本轮执行失败，未返回有效回复。");
      }
      transcriptReply = outcome.reply;
    } else {
      transcriptReply = readTranscriptLastReply(conversationId, {
        brainDir: deps.brainDir,
        homeDir: deps.homeDir,
      });
    }
  }

  const freshSummary =
    isResumed && beforeSummary && lastSummary === beforeSummary
      ? null
      : lastSummary;

  const outputText =
    directOutput ||
    transcriptReply ||
    freshSummary ||
    `已在 Antigravity 桌面端会话 ${conversationId} 完成处理，可在 Antigravity 窗口中查看完整过程。`;

  return {
    externalSessionId: conversationId,
    outputText,
  };
}

export async function dispatchToAntigravityUi(
  invocation,
  env = process.env,
  deps = {},
) {
  const sent = await sendToAntigravityUi(invocation, env, deps);
  await deps.onDispatched?.(sent);
  return watchAntigravityTurn(sent, env, deps);
}

export async function listAntigravityConversations(env = process.env, deps = {}) {
  const lsAddress = trimOrNull(deps.lsAddress ?? env.ANTIGRAVITY_LS_ADDRESS);
  const csrfToken = trimOrNull(deps.csrfToken ?? env.ANTIGRAVITY_CSRF_TOKEN);
  if (!lsAddress || !csrfToken) return null;
  const fetchImpl = deps.fetchImpl || globalThis.fetch;
  const payload = await callConversationService(
    fetchImpl,
    lsAddress,
    csrfToken,
    "ListConversations",
    { pageSize: 30, includeArchived: false },
  );
  const rawList = Array.isArray(payload?.conversations)
    ? payload.conversations
    : Array.isArray(payload?.items)
      ? payload.items
      : [];
  const sessions = [];
  for (const conv of rawList) {
    const id = trimOrNull(conv?.id ?? conv?.conversationId);
    if (!id) continue;
    const rawTitle =
      trimOrNull(conv?.annotations?.title) ||
      trimOrNull(conv?.state?.summary) ||
      trimOrNull(conv?.title) ||
      "未命名会话";
    const projectId =
      trimOrNull(conv?.metadata?.projectId) || trimOrNull(conv?.projectId);
    const updatedAt =
      trimOrNull(conv?.state?.updateTime) ||
      trimOrNull(conv?.updatedAt) ||
      trimOrNull(conv?.updateTime);
    sessions.push({
      id,
      title: rawTitle.slice(0, 120),
      projectId,
      updatedAt,
    });
  }
  sessions.sort((a, b) => {
    const ta = a.updatedAt ? Date.parse(a.updatedAt) || 0 : 0;
    const tb = b.updatedAt ? Date.parse(b.updatedAt) || 0 : 0;
    return tb - ta;
  });
  return sessions.slice(0, 30);
}

export async function syncAntigravitySessions({
  fetchImpl = globalThis.fetch,
  morphzUrl,
  token,
  env = process.env,
  lsAddress,
  csrfToken,
  sessions: providedSessions,
  instanceId,
  startedAtMs,
} = {}) {
  if (!morphzUrl || !token) return false;
  const sessions = Array.isArray(providedSessions)
    ? providedSessions
    : await listAntigravityConversations(env, {
        fetchImpl,
        lsAddress,
        csrfToken,
      }).catch(() => null);
  if (!sessions) return false;
  const res = await fetchImpl(
    `${morphzUrl}/api/platform/collaborators/bridge/sessions`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        ...buildBridgeHeaders(instanceId, startedAtMs),
      },
      body: JSON.stringify({
        driver: "agy",
        sessions,
      }),
    },
  );
  return res.ok;
}

async function reportInvocation(fetchImpl, baseUrl, token, invocationId, patch) {
  const res = await fetchImpl(
    `${baseUrl}/api/platform/collaborators/bridge/invocations/${encodeURIComponent(invocationId)}/report`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(patch),
    },
  );
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    const err = new Error(`report failed (${res.status}): ${text || res.statusText}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

function isRetryableReportError(err) {
  if (!err) return false;
  if (typeof err.status === "number") {
    return err.status >= 500 || err.status === 429;
  }
  return true;
}

export async function runBridgeLoop(options = {}) {
  const env = options.env || process.env;
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const token = trimOrNull(options.token || env.MORPHZ_TOKEN);
  if (!token) {
    throw new Error("缺少 MORPHZ_TOKEN。");
  }

  const fixedMorphzUrl = trimOrNull(options.morphzUrl)?.replace(/\/+$/, "") || null;
  const discoverOpts = {
    dataDirs: options.dataDirs,
    homeDir: options.homeDir,
    platform: options.platform,
    checkPid: options.checkPid,
    isProcessAlive: options.isProcessAlive,
  };
  let morphzUrl = fixedMorphzUrl || discoverMorphzUrl(env, discoverOpts);
  if (!morphzUrl && options.failFastOnMissingUrl === true) {
    throw new Error("无法定位本地 Morphz 服务地址。");
  }

  const waitSeconds = options.waitSeconds ?? 25;
  const maxPolls = options.maxPolls ?? Infinity;
  const externalSignal = options.signal;
  const bridgeInstanceId = trimOrNull(options.instanceId) || randomUUID();
  const bridgeStartedAtMs =
    typeof options.startedAtMs === "number" &&
    Number.isFinite(options.startedAtMs) &&
    options.startedAtMs > 0
      ? Math.trunc(options.startedAtMs)
      : Date.now();
  const bridgeHeaders = buildBridgeHeaders(bridgeInstanceId, bridgeStartedAtMs);

  const watchParent =
    options.watchParent === true ||
    options.getPpid !== undefined ||
    options.isParentAlive !== undefined;
  const getPpid = options.getPpid || (() => process.ppid);
  const checkParentAlive = options.isParentAlive || isProcessAlive;
  const initialPpid = watchParent ? getPpid() : null;
  const isParentGone = () => {
    if (!watchParent) return false;
    const currentPpid = getPpid();
    if (process.platform !== "win32" && currentPpid <= 1) return true;
    if (
      initialPpid !== null &&
      initialPpid > 1 &&
      (currentPpid !== initialPpid || !checkParentAlive(initialPpid))
    ) {
      return true;
    }
    return false;
  };

  const loopController = new AbortController();
  const loopSignal = loopController.signal;
  let exitReason = "completed";
  const onExternalAbort = () => {
    if (exitReason === "completed") exitReason = "aborted";
    loopController.abort();
  };
  if (externalSignal) {
    if (externalSignal.aborted) {
      exitReason = "aborted";
      loopController.abort();
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  let parentCheckTimer = null;
  if (watchParent && !loopSignal.aborted) {
    if (isParentGone()) {
      console.error("[morphz-antigravity-bridge] parent process exited, stopping.");
      exitReason = "parent-exited";
      loopController.abort();
    } else {
      parentCheckTimer = setInterval(() => {
        if (isParentGone() && !loopSignal.aborted) {
          console.error("[morphz-antigravity-bridge] parent process exited, stopping.");
          exitReason = "parent-exited";
          loopController.abort();
        }
      }, options.parentCheckIntervalMs ?? DEFAULT_PARENT_CHECK_INTERVAL_MS);
      parentCheckTimer.unref?.();
    }
  }

  const hasLs = Boolean(
    trimOrNull(env.ANTIGRAVITY_LS_ADDRESS) && trimOrNull(env.ANTIGRAVITY_CSRF_TOKEN),
  );
  const sessionSyncIntervalMs = options.sessionSyncIntervalMs ?? SESSION_SYNC_INTERVAL_MS;
  const lsFailureExitThreshold =
    options.lsFailureExitThreshold ?? DEFAULT_LS_FAILURE_EXIT_THRESHOLD;
  const initialLsFailureExitThreshold =
    options.initialLsFailureExitThreshold ?? DEFAULT_INITIAL_LS_FAILURE_EXIT_THRESHOLD;

  const inFlight = new Set();
  const activeTasks = new Set();
  let errorStreak = 0;
  let polls = 0;
  let hasSyncedOnce = false;
  let lastSyncAt = 0;
  let lsEverConnected = false;
  let lsUnreachableStreak = 0;
  let lastLsCheckAt = 0;
  let forceLsCheck = true;
  let pendingSessions = null;

  const maybeSyncSessions = async (activeUrl, force = false, preFetchedSessions = null) => {
    const now = Date.now();
    if (
      !Array.isArray(preFetchedSessions) &&
      !force &&
      hasSyncedOnce &&
      now - lastSyncAt < sessionSyncIntervalMs
    ) {
      return;
    }
    try {
      const synced = await syncAntigravitySessions({
        fetchImpl,
        morphzUrl: activeUrl,
        token,
        env,
        sessions: Array.isArray(preFetchedSessions) ? preFetchedSessions : undefined,
        instanceId: bridgeInstanceId,
        startedAtMs: bridgeStartedAtMs,
      });
      if (synced) {
        hasSyncedOnce = true;
        lastSyncAt = Date.now();
        pendingSessions = null;
      }
    } catch {
      // Best-effort session discovery sync; never block invocation polling.
    }
  };

  const watchSelfScript = options.watchSelfScript === true;
  const selfScriptPath = watchSelfScript ? fileURLToPath(import.meta.url) : null;
  let initialScriptMtimeMs = null;
  if (selfScriptPath) {
    try {
      initialScriptMtimeMs = statSync(selfScriptPath).mtimeMs;
    } catch {
      initialScriptMtimeMs = null;
    }
  }
  const hasScriptUpdated = () => {
    if (!selfScriptPath || initialScriptMtimeMs === null) return false;
    try {
      return statSync(selfScriptPath).mtimeMs !== initialScriptMtimeMs;
    } catch {
      return false;
    }
  };
  const reportRetryMaxMs =
    options.reportRetryMaxMs ?? DEFAULT_TERMINAL_RETRY_MAX_MS;
  const reportWithRetry = async (invocationId, patch) => {
    const deadline = Date.now() + reportRetryMaxMs;
    let attempt = 0;
    while (!loopSignal.aborted) {
      attempt += 1;
      let targetUrl = morphzUrl;
      if (!fixedMorphzUrl && (!targetUrl || attempt > 1)) {
        const discovered = discoverMorphzUrl(env, discoverOpts);
        if (discovered) {
          targetUrl = discovered;
          morphzUrl = discovered;
        }
      }
      if (!targetUrl) {
        if (Date.now() >= deadline) {
          throw new Error("无法定位本地 Morphz 服务地址以回传结果。");
        }
        const waitMs =
          options.retryBackoffMs ?? Math.min(10_000, 1000 * Math.pow(2, attempt - 1));
        await sleep(waitMs, loopSignal);
        continue;
      }
      try {
        return await reportInvocation(fetchImpl, targetUrl, token, invocationId, patch);
      } catch (err) {
        if (loopSignal.aborted || !isRetryableReportError(err) || Date.now() >= deadline) {
          throw err;
        }
        if (!fixedMorphzUrl) {
          morphzUrl = null;
        }
        const waitMs =
          options.retryBackoffMs ?? Math.min(10_000, 1000 * Math.pow(2, attempt - 1));
        await sleep(waitMs, loopSignal);
      }
    }
    return null;
  };

  try {
    while (polls < maxPolls && !loopSignal.aborted) {
      if (isParentGone()) {
        console.error("[morphz-antigravity-bridge] parent process exited, stopping.");
        exitReason = "parent-exited";
        loopController.abort();
        break;
      }
      if (activeTasks.size === 0 && hasScriptUpdated()) {
        console.error("[morphz-antigravity-bridge] script updated on disk, restarting gracefully.");
        exitReason = "script-updated";
        break;
      }
      polls += 1;

      if (
        hasLs &&
        (forceLsCheck ||
          lsUnreachableStreak > 0 ||
          Date.now() - lastLsCheckAt >= sessionSyncIntervalMs)
      ) {
        try {
          const sessions = await listAntigravityConversations(env, { fetchImpl });
          lsEverConnected = true;
          lsUnreachableStreak = 0;
          forceLsCheck = false;
          lastLsCheckAt = Date.now();
          pendingSessions = sessions;
        } catch (err) {
          if (loopSignal.aborted) break;
          lsUnreachableStreak += 1;
          pendingSessions = null;
          const threshold = lsEverConnected
            ? lsFailureExitThreshold
            : initialLsFailureExitThreshold;
          const msg = err instanceof Error ? err.message : String(err);
          console.error(
            `[morphz-antigravity-bridge] Antigravity LS unreachable (${lsUnreachableStreak}/${threshold}): ${msg}`,
          );
          if (lsUnreachableStreak >= threshold) {
            exitReason = "ls-unreachable";
            break;
          }
          const lsBackoffMs =
            options.retryBackoffMs ?? Math.min(5000, 1000 * lsUnreachableStreak);
          await sleep(lsBackoffMs, loopSignal);
          continue;
        }
        if (loopSignal.aborted) break;
      }

      try {
        if (!fixedMorphzUrl && (!morphzUrl || errorStreak > 0)) {
          morphzUrl = discoverMorphzUrl(env, discoverOpts);
        }
        if (!morphzUrl) {
          throw new Error("无法定位本地 Morphz 服务地址。");
        }
        const activeUrl = morphzUrl;
        if (hasLs && pendingSessions !== null) {
          await maybeSyncSessions(activeUrl, true, pendingSessions);
        } else if (
          hasLs &&
          (!hasSyncedOnce || Date.now() - lastSyncAt >= sessionSyncIntervalMs)
        ) {
          await maybeSyncSessions(activeUrl, !hasSyncedOnce);
        }

        const pollRes = await fetchImpl(
          `${activeUrl}/api/platform/collaborators/bridge/poll?driver=agy&waitSeconds=${waitSeconds}`,
          {
            method: "GET",
            headers: {
              Authorization: `Bearer ${token}`,
              ...bridgeHeaders,
            },
            signal: loopSignal,
          },
        );
        if (!pollRes.ok) {
          const bodyText = await pollRes.text().catch(() => "");
          throw new Error(`bridge poll failed (${pollRes.status}): ${bodyText}`);
        }
        errorStreak = 0;
        const payload = await pollRes.json();
        if (payload?.superseded === true) {
          console.error(
            "[morphz-antigravity-bridge] bridge instance superseded by newer instance, exiting.",
          );
          exitReason = "superseded";
          break;
        }
        const items = Array.isArray(payload?.invocations) ? payload.invocations : [];
        for (const item of items) {
          if (!item?.id || inFlight.has(item.id)) continue;
          inFlight.add(item.id);
          let task;
          task = (async () => {
            try {
              let target;
              if (item.bridgeAction === "resume_watch") {
                const cp = item.watchCheckpoint || {};
                const convId =
                  trimOrNull(item.externalSessionId) ||
                  trimOrNull(item.resumedSessionId);
                if (!convId) {
                  return;
                }
                const hasBaseline =
                  (typeof cp.baselineByteOffset === "number" && cp.baselineByteOffset >= 0) ||
                  (typeof cp.baselineStepIndex === "number" && cp.baselineStepIndex >= 0);
                target = {
                  externalSessionId: convId,
                  isResumed: true,
                  directOutput: null,
                  initialSummary: trimOrNull(cp.baselineSummary),
                  beforeUpdateTime: trimOrNull(cp.baselineUpdateTime),
                  beforeSummary: trimOrNull(cp.baselineSummary),
                  beforeTranscript: hasBaseline
                    ? {
                        byteLength:
                          typeof cp.baselineByteOffset === "number"
                            ? cp.baselineByteOffset
                            : 0,
                        maxStepIndex:
                          typeof cp.baselineStepIndex === "number"
                            ? cp.baselineStepIndex
                            : null,
                      }
                    : null,
                  promptSnippet: extractPromptSnippet(item.prompt),
                };
              } else {
                target = await sendToAntigravityUi(item, env, {
                  ...options.dispatchDeps,
                  signal: loopSignal,
                });
                const dispatchedText = target.isResumed
                  ? "已送达 Antigravity 桌面端会话，正在执行"
                  : "已在 Antigravity 桌面端新建会话并送达，正在执行";
                const dispatchedRes = await reportWithRetry(item.id, {
                  phase: "dispatched",
                  externalSessionId: target.externalSessionId ?? null,
                  progressText: dispatchedText,
                  watchCheckpoint: {
                    baselineByteOffset: target.beforeTranscript?.byteLength ?? null,
                    baselineStepIndex: target.beforeTranscript?.maxStepIndex ?? null,
                    baselineUpdateTime: target.beforeUpdateTime ?? null,
                    baselineSummary: target.beforeSummary ?? null,
                    lastActivityAt: new Date().toISOString(),
                  },
                }).catch(() => null);
                if (dispatchedRes?.status && dispatchedRes.status !== "running") {
                  return;
                }
              }

              const result = await watchAntigravityTurn(target, env, {
                ...options.dispatchDeps,
                signal: loopSignal,
                onProgress: async (progress) => {
                  const res = await reportInvocation(
                    fetchImpl,
                    morphzUrl || activeUrl,
                    token,
                    item.id,
                    {
                      phase: "progress",
                      externalSessionId: progress.externalSessionId ?? null,
                      progressText: progress.progressText ?? null,
                      ...(progress.watchCheckpoint
                        ? { watchCheckpoint: progress.watchCheckpoint }
                        : {}),
                    },
                  ).catch(() => null);
                  if (res?.status && res.status !== "running") {
                    return { stop: true };
                  }
                  return null;
                },
              });
              if (result?.stoppedRemotely) {
                return;
              }
              await reportWithRetry(item.id, {
                phase: "terminal",
                status: "completed",
                externalSessionId: result.externalSessionId ?? null,
                outputText: result.outputText ?? null,
                progressText: "已完成",
                exitCode: 0,
              });
              if (hasLs) {
                await maybeSyncSessions(morphzUrl || activeUrl, true);
              }
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              if (
                hasLs &&
                /connection refused|econnrefused|unavailable|fetch failed|401|403/i.test(
                  msg,
                )
              ) {
                forceLsCheck = true;
              }
              await reportWithRetry(item.id, {
                phase: "terminal",
                status: "failed",
                errorMessage: msg,
                progressText: "执行失败",
                exitCode: 1,
              }).catch(() => {});
            } finally {
              inFlight.delete(item.id);
              activeTasks.delete(task);
            }
          })();
          activeTasks.add(task);
        }
      } catch (err) {
        if (loopSignal.aborted) break;
        errorStreak += 1;
        if (!fixedMorphzUrl) {
          morphzUrl = null;
        }
        const backoffMs =
          options.retryBackoffMs ?? Math.min(15_000, 1000 * Math.pow(2, errorStreak - 1));
        await sleep(backoffMs, loopSignal);
      }
    }
  } finally {
    if (parentCheckTimer !== null) {
      clearInterval(parentCheckTimer);
      parentCheckTimer = null;
    }
    if (externalSignal) {
      externalSignal.removeEventListener("abort", onExternalAbort);
    }
  }

  await Promise.allSettled(activeTasks);
  return { exitReason };
}

const isMain =
  process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  runBridgeLoop({ signal: controller.signal, watchParent: true, watchSelfScript: true })
    .then((result) => {
      if (result?.exitReason === "ls-unreachable") {
        process.exitCode = 1;
      }
    })
    .catch((err) => {
      console.error("[morphz-antigravity-bridge]", err instanceof Error ? err.message : err);
      process.exitCode = 1;
    });
}
