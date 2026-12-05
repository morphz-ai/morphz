import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createWritingEngine } from "./engine.mjs";
import { loadClient } from "./session-io.mjs";
import { writeRequest, reviewRequest, aliasPattern } from "./requests.mjs";

export function writingMemory({ author = [], manuscripts = {} } = {}) {
  const validateFrames = (ids) => {
    if (
      !Array.isArray(ids) ||
      ids.length > 12 ||
      ids.some(
        (id) =>
          typeof id !== "string" ||
          !id ||
          Buffer.byteLength(id) > 256 ||
          /\p{Cc}/u.test(id),
      )
    )
      throw new Error("写作记忆设置无效。");
    return ids;
  };
  validateFrames(author);
  if (!manuscripts || typeof manuscripts !== "object" || Array.isArray(manuscripts))
    throw new Error("文稿记忆设置无效。");
  return (scope) => {
    const documentId = scope.split("/")[1];
    const specific = Object.hasOwn(manuscripts, documentId)
      ? validateFrames(manuscripts[documentId])
      : [];
    return validateFrames([...new Set([...author, ...specific])]);
  };
}

export async function openDesktopWritingRuntime(
  directory,
  directoryConfig = join(directory, "..", "writing"),
) {
  const binding = JSON.parse(
    await readFile(join(directoryConfig, "session.json"), "utf8"),
  );
  if (
    !binding.snapshot ||
    typeof binding.sourceSession !== "string" ||
    typeof binding.sessionId !== "string" ||
    binding.sessionId === binding.sourceSession ||
    !aliasPattern.test(binding.model)
  )
    throw new Error("写作会话设置无效。");
  const models = new Map([
    [
      binding.model,
      { on: binding.effort === "none" ? undefined : binding.effort, off: true },
    ],
  ]);
  try {
    const options = JSON.parse(
      await readFile(join(directoryConfig, "models.json"), "utf8"),
    );
    if (!Array.isArray(options) || options.length > 11)
      throw new Error("写作模型设置无效。");
    for (const { alias, effort, off } of options) {
      if (
        !aliasPattern.test(alias) ||
        models.has(alias) ||
        typeof off !== "boolean" ||
        (effort !== null &&
          !["minimal", "low", "medium", "high", "xhigh", "max"].includes(
            effort,
          )) ||
        (!effort && !off)
      )
        throw new Error("写作模型设置无效。");
      models.set(alias, { on: effort ?? undefined, off });
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const options = {
    configPath: join(directory, "runtime.json"),
    sourceSession: binding.sourceSession,
    model: binding.model,
    effort: binding.effort,
    maxCalls: null,
    freshCursor: true,
    timeoutMs: 55_000,
  };
  const selectMemory = writingMemory(binding.memory);
  const [completion, review] = await Promise.all([
    loadClient({
      ...options,
      request: (input) => writeRequest(input, selectMemory(input.scope)),
    }),
    loadClient({
      ...options,
      request: (input) => reviewRequest(input, selectMemory(input.scope)),
    }),
  ]);
  const [session, capabilities] = await Promise.all([
    completion.json("/api/sessions/" + encodeURIComponent(binding.sessionId)),
    completion.json("/api/session-io/capabilities"),
  ]);
  if (capabilities.input_context !== true)
    throw new Error("当前 Runtime 还不支持按文稿筛选写作记忆。");
  if (
    session.id !== binding.sessionId ||
    session.context_id !== binding.contextId ||
    session.agent_id !== binding.agentId
  )
    throw new Error("写作会话的记忆来源与本机设置不一致。");
  for (const client of [completion, review]) {
    client.session = session;
    client.provenance = binding;
    client.prepared = Promise.resolve(binding);
  }
  return createWritingEngine({ completion, review, models });
}
