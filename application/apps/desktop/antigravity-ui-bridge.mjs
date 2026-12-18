import { execFile as execFileCb } from "node:child_process";
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_POLL_TIMEOUT_MS = 15 * 60 * 1000;
const DEFAULT_GET_CONVERSATION_INTERVAL_MS = 1000;
const MAX_TRANSCRIPT_TAIL_BYTES = 256 * 1024;

function trimOrNull(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function defaultMorphzDataDirs(home = homedir(), platform = process.platform, env = process.env) {
  if (platform === "darwin") {
    return [
      join(home, "Library", "Application Support", "Morphz", "application"),
      join(home, "Library", "Application Support", "MorphzWork"),
    ];
  }
  if (platform === "win32") {
    const appData = env.APPDATA || join(home, "AppData", "Roaming");
    return [
      join(appData, "Morphz", "application"),
      join(appData, "MorphzWork"),
    ];
  }
  const xdg = env.XDG_DATA_HOME || join(home, ".local", "share");
  return [
    join(xdg, "morphz", "application"),
    join(xdg, "morphz-work"),
  ];
}

export function discoverMorphzUrl(env = process.env, options = {}) {
  const fromEnv = trimOrNull(env.MORPHZ_URL);
  if (fromEnv) {
    return fromEnv.replace(/\/+$/, "");
  }
  const dirs =
    options.dataDirs ||
    defaultMorphzDataDirs(options.homeDir || homedir(), options.platform || process.platform, env);
  for (const dir of dirs) {
    const file = join(dir, "local-api.json");
    if (!existsSync(file)) continue;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8"));
      const explicitUrl = trimOrNull(parsed?.url);
      if (explicitUrl) return explicitUrl.replace(/\/+$/, "");
      const port = Number(parsed?.port);
      if (Number.isInteger(port) && port > 0 && port <= 65535) {
        const host = trimOrNull(parsed?.host) || "127.0.0.1";
        return `http://${host}:${port}`;
      }
    } catch {
      // Ignore malformed/partial local-api.json files and keep probing.
    }
  }
  return null;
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
        timeout: opts.timeout ?? DEFAULT_POLL_TIMEOUT_MS,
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

export function readTranscriptLastReply(conversationId, options = {}) {
  const cid = trimOrNull(conversationId);
  if (!cid) return null;
  const brainRoot =
    options.brainDir ||
    join(options.homeDir || homedir(), ".gemini", "antigravity", "brain");
  const transcriptPath = join(cid, ".system_generated", "logs", "transcript.jsonl");
  const fullPath = join(brainRoot, transcriptPath);
  if (!existsSync(fullPath)) return null;
  let fd;
  try {
    fd = openSync(fullPath, "r");
    const size = fstatSync(fd).size;
    if (size <= 0) return null;
    const readBytes = Math.min(size, MAX_TRANSCRIPT_TAIL_BYTES);
    const startOffset = size - readBytes;
    const buf = Buffer.allocUnsafe(readBytes);
    readSync(fd, buf, 0, readBytes, startOffset);
    const rawText = buf.toString("utf8");
    const lines = rawText.split(/\r?\n/);
    if (startOffset > 0 && lines.length > 0) {
      // Drop potentially truncated partial first line when tailing a large file.
      lines.shift();
    }
    let fallbackReply = null;
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = trimOrNull(lines[i]);
      if (!line) continue;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (parsed?.type !== "PLANNER_RESPONSE") continue;
      const content = trimOrNull(parsed?.content);
      if (!content) continue;
      const hasToolCalls =
        Array.isArray(parsed?.tool_calls) && parsed.tool_calls.length > 0;
      if (!hasToolCalls) {
        return content;
      }
      if (!fallbackReply) {
        fallbackReply = content;
      }
    }
    return fallbackReply;
  } catch {
    return null;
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
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function dispatchToAntigravityUi(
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
      return defaultExecCommand(bin, args, { cwd, env });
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
  let directOutput = null;
  let lastSummary = null;
  let beforeUpdateTime = null;
  const effectivePrompt = formatBridgePrompt(invocation);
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
      await deps.onProgress?.({
        externalSessionId: conversationId,
        progressText: "已在 Antigravity 桌面端新建会话，等待回复",
      });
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
        } catch {
          // Best-effort snapshot before sending follow-up message.
        }
      }
      await deps.onProgress?.({
        externalSessionId: conversationId,
        progressText: "正在续写 Antigravity 桌面端会话",
      });
      let sent;
      try {
        sent = await execAgentApi(
          ["send-message", "--as-user", "--", conversationId, effectivePrompt],
          invocation.cwd,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/as-user|sidecar/i.test(msg)) {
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
    await deps.onProgress?.({
      externalSessionId: conversationId,
      progressText: "已在 Antigravity 桌面端建立会话，等待回复",
    });
  }

  if (hasLs && conversationId) {
    const timeoutMs = deps.pollTimeoutMs ?? DEFAULT_POLL_TIMEOUT_MS;
    const intervalMs = deps.pollIntervalMs ?? DEFAULT_GET_CONVERSATION_INTERVAL_MS;
    const deadline = Date.now() + timeoutMs;
    let settled = false;
    let staleIdleSkipped = 0;
    while (Date.now() < deadline) {
      if (deps.signal?.aborted) break;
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
      if (runState === "RUN_STATE_IDLE") {
        if (beforeUpdateTime && updateTime === beforeUpdateTime && staleIdleSkipped < 2) {
          staleIdleSkipped += 1;
        } else {
          settled = true;
          break;
        }
      } else {
        beforeUpdateTime = null;
      }
      if (runState === "RUN_STATE_CANCELLING") {
        await deps.onProgress?.({
          externalSessionId: conversationId,
          progressText: "Antigravity 会话正在取消",
        });
      } else if (summary) {
        await deps.onProgress?.({
          externalSessionId: conversationId,
          progressText: summary.slice(0, 120),
        });
      }
      await sleep(intervalMs, deps.signal);
    }
    if (!settled && Date.now() >= deadline) {
      throw new Error("等待 Antigravity 桌面端执行超时。");
    }
  }

  const transcriptReply = conversationId
    ? readTranscriptLastReply(conversationId, {
        brainDir: deps.brainDir,
        homeDir: deps.homeDir,
      })
    : null;

  const outputText =
    directOutput ||
    transcriptReply ||
    lastSummary ||
    `已在 Antigravity 桌面端会话 ${conversationId} 完成处理，可在 Antigravity 窗口中查看完整过程。`;

  return {
    externalSessionId: conversationId,
    outputText,
  };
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
    throw new Error(`report failed (${res.status}): ${text || res.statusText}`);
  }
  return res.json();
}

export async function runBridgeLoop(options = {}) {
  const env = options.env || process.env;
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const token = trimOrNull(options.token || env.MORPHZ_TOKEN);
  const morphzUrl = (
    options.morphzUrl ||
    discoverMorphzUrl(env, {
      dataDirs: options.dataDirs,
      homeDir: options.homeDir,
      platform: options.platform,
    })
  )?.replace(/\/+$/, "");

  if (!token || !morphzUrl) {
    throw new Error("缺少 MORPHZ_TOKEN 或无法定位本地 Morphz 服务地址。");
  }

  const waitSeconds = options.waitSeconds ?? 25;
  const maxPolls = options.maxPolls ?? Infinity;
  const signal = options.signal;
  const inFlight = new Set();
  const activeTasks = new Set();
  let errorStreak = 0;
  let polls = 0;

  while (polls < maxPolls && !signal?.aborted) {
    polls += 1;
    try {
      const pollRes = await fetchImpl(
        `${morphzUrl}/api/platform/collaborators/bridge/poll?driver=agy&waitSeconds=${waitSeconds}`,
        {
          method: "GET",
          headers: {
            Authorization: `Bearer ${token}`,
          },
          signal,
        },
      );
      if (!pollRes.ok) {
        const bodyText = await pollRes.text().catch(() => "");
        throw new Error(`bridge poll failed (${pollRes.status}): ${bodyText}`);
      }
      errorStreak = 0;
      const payload = await pollRes.json();
      const items = Array.isArray(payload?.invocations) ? payload.invocations : [];
      for (const item of items) {
        if (!item?.id || inFlight.has(item.id)) continue;
        inFlight.add(item.id);
        let task;
        task = (async () => {
          try {
            await reportInvocation(fetchImpl, morphzUrl, token, item.id, {
              progressText: "已接入 Antigravity 桌面端，准备执行",
            }).catch(() => {});
            const result = await dispatchToAntigravityUi(item, env, {
              ...options.dispatchDeps,
              signal,
              onProgress: async (progress) => {
                await reportInvocation(fetchImpl, morphzUrl, token, item.id, {
                  externalSessionId: progress.externalSessionId ?? null,
                  progressText: progress.progressText ?? null,
                }).catch(() => {});
              },
            });
            await reportInvocation(fetchImpl, morphzUrl, token, item.id, {
              status: "completed",
              externalSessionId: result.externalSessionId ?? null,
              outputText: result.outputText ?? null,
              progressText: "已完成",
              exitCode: 0,
            });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            await reportInvocation(fetchImpl, morphzUrl, token, item.id, {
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
      if (signal?.aborted) break;
      errorStreak += 1;
      const backoffMs =
        options.retryBackoffMs ?? Math.min(15_000, 1000 * Math.pow(2, errorStreak - 1));
      await sleep(backoffMs, signal);
    }
  }

  await Promise.allSettled(activeTasks);
}

const isMain =
  process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  runBridgeLoop({ signal: controller.signal }).catch((err) => {
    console.error("[morphz-antigravity-bridge]", err instanceof Error ? err.message : err);
    process.exitCode = 1;
  });
}
