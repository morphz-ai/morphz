import { sha256 } from "@noble/hashes/sha2.js";
import { z } from "zod";
import { maxMessageImageBytes } from "../../core/src/message-attachment-policy.js";
import { hex } from "./identity.js";
import {
  BrowserEdgeHttpError,
  BrowserEdgeNode,
  type ClaimedBrowserJob,
} from "./node.js";
import { BrowserWorkspace, readBrowserText } from "./workspace.js";
import { executeBrowserProgram } from "./program.js";
import { readBrowserResource, resourceReadArgs } from "./resource-read.js";
import type { ExtensionDispatch } from "./extension.js";

const location = z
  .object({
    target_id: z.string(),
    path: z.string(),
    workspace_identity: z.string().optional(),
  })
  .strict();
const digestValue = z.string().regex(/^sha256:[0-9a-f]{64}$/u);
const transferArgs = z
  .object({
    _morphz_artifact_transfer_id: z.string(),
    source: location,
    destination: location,
    media_type: z.string().nullish(),
    origin: z.unknown().optional(),
    expected_source_digest: digestValue.nullish(),
    overwrite: z.enum(["deny", "replace"]),
  })
  .strict();
const transferChannel = z.object({
  direction: z.enum(["edge_to_runtime", "runtime_to_edge"]),
  payload_kind: z.enum(["file", "detect"]),
  size_bytes: z.number().int().nonnegative().nullish(),
  max_size_bytes: z.number().int().nonnegative().nullish(),
  expected_digest: digestValue.nullish(),
});
const textReadArgs = z
  .object({
    path: z.string(),
    offset: z.number().optional(),
    limit: z.number().optional(),
    start_line: z.number().optional(),
    end_line: z.number().optional(),
    expected_sha256: z.string().optional(),
    approval_scope: z.string().optional(),
  })
  .strict();
const writeArgs = z
  .object({
    path: z.string(),
    content: z.string(),
    mode: z.enum(["create", "overwrite"]),
    expected_sha256: z.string().optional(),
    approval_scope: z.string().optional(),
  })
  .strict();
const listArgs = z
  .object({
    path: z.string().optional(),
    glob: z.string().optional(),
    max_results: z.number().int().positive().optional(),
    include_hidden: z.boolean().optional(),
    include_directories: z.boolean().optional(),
    approval_scope: z.string().optional(),
  })
  .strict();
const editArgs = z
  .object({
    path: z.string(),
    expected_sha256: z.string(),
    approval_scope: z.string().optional(),
    edits: z
      .array(
        z
          .object({
            old_text: z.string().min(1),
            new_text: z.string(),
            replace_all: z.boolean().default(false),
          })
          .strict(),
      )
      .min(1)
      .max(32),
  })
  .strict();

function matchingDigest(actual: string, expected: string) {
  return actual === expected || actual.slice(7) === expected;
}

function exactEdits(text: string, edits: z.infer<typeof editArgs>["edits"]) {
  const spans: { start: number; end: number; replacement: string }[] = [];
  for (const edit of edits) {
    let start = text.indexOf(edit.old_text);
    if (start < 0) throw new Error("原文片段已变化。");
    do {
      const end = start + edit.old_text.length;
      spans.push({ start, end, replacement: edit.new_text });
      if (spans.length > 16_000) throw new Error("匹配太多，请缩小修改范围。");
      start = text.indexOf(edit.old_text, end);
      if (start >= 0 && !edit.replace_all)
        throw new Error("原文片段出现多次，请指定唯一片段。");
    } while (start >= 0);
  }
  spans.sort((a, b) => a.start - b.start);
  const pieces: string[] = [];
  let cursor = 0;
  let length = text.length;
  for (const { start, end, replacement } of spans) {
    if (start < cursor) throw new Error("多项修改的原文范围重叠。");
    length += replacement.length - (end - start);
    if (length > 2 * 1024 * 1024)
      throw new Error("编辑后的文件过大，请分文件处理。");
    pieces.push(text.slice(cursor, start), replacement);
    cursor = end;
  }
  pieces.push(text.slice(cursor));
  return pieces.join("");
}

function fileReceipt(
  digest: string,
  size: number,
  where: z.infer<typeof location>,
  args: z.infer<typeof transferArgs>,
) {
  return {
    artifact_id: digest,
    location: where,
    content_digest: digest,
    size_bytes: size,
    ...(args.media_type ? { media_type: args.media_type } : {}),
    ...(args.origin == null ? {} : { origin: args.origin }),
  };
}

async function hashFile(file: Blob, signal: AbortSignal) {
  const hasher = sha256.create();
  await file.stream().pipeTo(
    new WritableStream({
      write: (chunk) => {
        hasher.update(chunk);
      },
    }),
    { signal },
  );
  return `sha256:${hex(hasher.digest())}`;
}

async function readBrowserImage(
  file: Blob,
  args: z.infer<typeof textReadArgs>,
  signal: AbortSignal,
): Promise<string | undefined> {
  const header = String.fromCharCode(
    ...new Uint8Array(await file.slice(0, 12).arrayBuffer()),
  );
  signal.throwIfAborted();

  let mediaType: string;
  if (header.startsWith("\x89PNG\r\n\x1a\n")) mediaType = "image/png";
  else if (header.startsWith("\xff\xd8\xff")) mediaType = "image/jpeg";
  else if (header.startsWith("GIF87a") || header.startsWith("GIF89a"))
    mediaType = "image/gif";
  else if (header.startsWith("RIFF") && header.slice(8) === "WEBP")
    mediaType = "image/webp";
  else return;

  if (
    [args.offset, args.limit, args.start_line, args.end_line].some(
      (value) => value !== undefined,
    )
  )
    throw new Error("读取图片时请只提供文件路径和可选的文件版本。");
  if (file.size > maxMessageImageBytes)
    throw new Error("浏览器工作区的图片读取上限为 6 MB。");

  const bytes = new Uint8Array(await file.arrayBuffer());
  signal.throwIfAborted();
  const digest = "sha256:" + hex(sha256(bytes));
  if (args.expected_sha256 && !matchingDigest(digest, args.expected_sha256))
    throw new Error("文件版本已变更。");

  // Align chunks to complete Base64 groups and bound spread arguments on mobile WebKit.
  const chunkSize = 24 * 1024;
  const encoded: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    encoded.push(
      btoa(String.fromCharCode(...bytes.subarray(offset, offset + chunkSize))),
    );
  }
  const name = args.path.split("/").pop() || "image";
  // Edge's versioned ToolExecutionResult transport carries the image separately
  // from the text receipt so the Runtime can send it to vision-capable models.
  return JSON.stringify({
    _morphz_tool_result: {
      version: 1,
      text: JSON.stringify({
        kind: "model_visible_artifact",
        status: "loaded",
        path: args.path,
        name,
        media_type: mediaType,
        size_bytes: bytes.length,
        sha256: digest.slice(7),
      }),
      model_attachments: [
        {
          name,
          media_type: mediaType,
          data_base64: encoded.join(""),
        },
      ],
    },
  });
}

function sizeAndDigestMatch(
  channel: z.infer<typeof transferChannel> | undefined,
  size: number,
  digest: string,
  expectedDigest?: string | null,
) {
  if (
    !Number.isSafeInteger(size) ||
    size < 0 ||
    (channel?.size_bytes != null && size !== channel.size_bytes) ||
    (channel?.max_size_bytes != null && size > channel.max_size_bytes) ||
    (channel?.expected_digest && digest !== channel.expected_digest) ||
    (expectedDigest && digest !== expectedDigest)
  )
    throw new Error("传输文件与授权的字节数或文件版本不一致。");
}

async function transfer(
  node: BrowserEdgeNode,
  job: ClaimedBrowserJob,
  workspace: BrowserWorkspace,
  markEffects: () => Promise<void>,
  signal: AbortSignal,
) {
  const args = transferArgs.parse(JSON.parse(job.arguments));
  const route = job.route._morphz_edge_artifact_channel;
  const channel = route == null ? undefined : transferChannel.parse(route);
  const sourceLocal = args.source.target_id === node.binding.target_id;
  const destinationLocal =
    args.destination.target_id === node.binding.target_id;
  const base = `/jobs/${encodeURIComponent(job.job_id)}/artifact`;
  const auth = { "x-morphz-claim-token": job.claim_token };
  let digest: string;
  let size: number;

  if (
    sourceLocal &&
    (destinationLocal ? !channel : channel?.direction === "edge_to_runtime")
  ) {
    const file = await workspace.file(args.source.path);
    size = file.size;
    digest = await hashFile(file, signal);
    sizeAndDigestMatch(channel, size, digest, args.expected_source_digest);
    await markEffects();
    if (destinationLocal) {
      await workspace.write(args.destination.path, file.stream(), {
        replace: args.overwrite === "replace",
        signal,
      });
    } else {
      // Retry using Runtime's authoritative offset. A dropped response never
      // restarts this upload under a different Job or repeats a finished write.
      for (let attempt = 0; ; attempt++) {
        const status = z
          .object({
            offset: z.number().int().nonnegative(),
            completed: z.boolean(),
          })
          .parse(
            await node.json(
              await node.authorized(base + "/upload", {
                headers: auth,
                signal,
              }),
            ),
          );
        if (
          status.offset > size ||
          (status.completed && status.offset !== size)
        )
          throw new Error("云端的暂存大小与原文件不一致。");
        if (status.completed) break;
        try {
          const response = await node.authorized(base + "/upload", {
            method: "PUT",
            headers: {
              ...auth,
              "Content-Type": "application/octet-stream",
              "x-morphz-artifact-offset": String(status.offset),
              "x-morphz-artifact-total-size": String(size),
              "x-morphz-content-digest": digest,
            },
            body: file.slice(status.offset),
            signal,
          });
          const receipt = z
            .object({ size_bytes: z.number(), content_digest: digestValue })
            .parse(await node.json(response));
          if (receipt.size_bytes !== size || receipt.content_digest !== digest)
            throw new Error("云端传输回执不一致。");
          break;
        } catch (error) {
          if (attempt >= 1 || signal.aborted) throw error;
        }
      }
    }
  } else if (destinationLocal && channel?.direction === "runtime_to_edge") {
    const response = await node.authorized(base + "/download", {
      headers: auth,
      signal,
    });
    if (!response.ok) await node.json(response);
    const total = response.headers.get("x-morphz-artifact-total-size");
    digest = digestValue.parse(response.headers.get("x-morphz-content-digest"));
    if (total === null || !response.body)
      throw new Error("云端传输缺少文件大小或内容。");
    size = Number(total);
    sizeAndDigestMatch(channel, size, digest, args.expected_source_digest);
    const hasher = sha256.create();
    let received = 0;
    const verify = new TransformStream<
      Uint8Array<ArrayBuffer>,
      Uint8Array<ArrayBuffer>
    >({
      transform(chunk, controller) {
        received += chunk.length;
        if (received > size) throw new Error("文件超出声明大小。");
        hasher.update(chunk);
        controller.enqueue(chunk);
      },
      flush() {
        if (received !== size || `sha256:${hex(hasher.digest())}` !== digest)
          throw new Error("云端文件的大小或摘要不一致。");
      },
    });
    await markEffects();
    await workspace.write(
      args.destination.path,
      response.body.pipeThrough(verify),
      {
        replace: args.overwrite === "replace",
        signal,
      },
    );
  } else {
    throw new Error("浏览器传输命令与已授权的执行路线不一致。");
  }

  return JSON.stringify({
    transfer_id: args._morphz_artifact_transfer_id,
    source: fileReceipt(digest, size, args.source, args),
    destination: fileReceipt(digest, size, args.destination, args),
    transport:
      destinationLocal && sourceLocal ? "browser_copy" : "browser_edge",
    bytes_transferred: size,
  });
}

export async function runBrowserJob(
  node: BrowserEdgeNode,
  initialJob: ClaimedBrowserJob,
  workspace: BrowserWorkspace,
  closeSignal: AbortSignal,
  dispatch?: ExtensionDispatch,
) {
  let job = initialJob;
  let heartbeat = Promise.resolve();
  const lease = new AbortController();
  const signal = AbortSignal.any([closeSignal, lease.signal]);
  function renew(effects = false) {
    heartbeat = heartbeat.then(async () => {
      signal.throwIfAborted();
      job = await node.renew(job, effects);
      if (job.status !== "claimed") lease.abort(new Error("执行租约已结束。"));
      signal.throwIfAborted();
    });
    void heartbeat.catch((error) => lease.abort(error));
    return heartbeat;
  }
  // Only active work renews a lease. A running program can otherwise reach its
  // entire compute deadline before the normal lease heartbeat observes cancel.
  const renewalMs = ["run_program", "browser_use"].includes(job.tool_name)
    ? 1_000
    : 12_000;
  let timer: ReturnType<typeof setTimeout>;
  let finished = false;
  function scheduleRenewal() {
    timer = setTimeout(() => {
      void renew().then(
        () => {
          if (!finished) scheduleRenewal();
        },
        () => {},
      );
    }, renewalMs);
  }
  scheduleRenewal();
  let result: { output: string } | { error: string };
  try {
    if (job.tool_name === "browser_use") {
      if (!dispatch)
        throw new Error("此浏览器未连接网页扩展，请从工具栏连接当前工作区。");
      result = {
        output: await dispatch(job, workspace, signal, () => renew(true)),
      };
    } else if (job.tool_name === "read") {
      const raw = JSON.parse(job.arguments) as Record<string, unknown>;
      const structured = ["ref", "view", "select", "cursor"].some((key) =>
        Object.hasOwn(raw, key),
      );
      if (structured) {
        result = {
          output: await readBrowserResource(
            workspace,
            resourceReadArgs.parse(raw),
            node.binding.target_id,
            AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
          ),
        };
      } else {
        const args = textReadArgs.parse(raw);
        const file = await workspace.file(args.path).catch((error: unknown) => {
          if (
            error instanceof DOMException &&
            ["TypeMismatchError", "NotFoundError"].includes(error.name)
          )
            return null;
          throw error;
        });
        if (
          !file ||
          (!["offset", "start_line", "end_line", "expected_sha256"].some(
            (key) => Object.hasOwn(raw, key),
          ) &&
            (file.size > 512 * 1024 ||
              /\.(pdf|mp4|m4v|mov|webm|mkv|wav|m4a|mp3|aac|flac|ogg|opus|csv|tsv|vtt|srt|zip|docx|pptx|xlsx)$/iu.test(
                args.path,
              )))
        ) {
          result = {
            output: await readBrowserResource(
              workspace,
              resourceReadArgs.parse(raw),
              node.binding.target_id,
              AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
            ),
          };
        } else {
          const image = await readBrowserImage(file, args, signal);
          if (image !== undefined) {
            result = { output: image };
          } else {
            if (args.expected_sha256 && file.size > 512 * 1024)
              throw new Error("READ_INPUT_LIMIT: 大文件使用有版本的字节续读。");
            const digest =
              args.expected_sha256 || file.size <= 65536
                ? await hashFile(file, signal)
                : undefined;
            if (
              args.expected_sha256 &&
              (!digest || !matchingDigest(digest, args.expected_sha256))
            )
              throw new Error("文件版本已变更。");
            result = {
              output: JSON.stringify({
                ...(digest ? { sha256: digest.slice(7) } : {}),
                ...(await readBrowserText(file, args, signal)),
              }),
            };
          }
        }
      }
    } else if (job.tool_name === "run_program") {
      const authority = z
        .object({ network: z.boolean() })
        .safeParse(job.route.__morphz_edge_authority);
      result = {
        output: JSON.stringify(
          await executeBrowserProgram(
            workspace,
            job.job_id,
            job.arguments,
            () => renew(true),
            signal,
            authority.success && authority.data.network,
          ),
        ),
      };
    } else if (job.tool_name === "list_files") {
      const args = listArgs.parse(JSON.parse(job.arguments));
      const path = !args.path || args.path === "." ? "/workspace" : args.path;
      result = {
        output: JSON.stringify(await workspace.list(path, args, signal)),
      };
    } else if (job.tool_name === "edit") {
      const args = editArgs.parse(JSON.parse(job.arguments));
      const file = await workspace.file(args.path);
      if (file.size > 1024 * 1024)
        throw new Error("文件过大，浏览器端精确修改上限为 1 MiB。");
      if (!matchingDigest(await hashFile(file, signal), args.expected_sha256))
        throw new Error("文件版本已变更。");
      const text = new TextDecoder("utf-8", {
        fatal: true,
        ignoreBOM: true,
      }).decode(await file.arrayBuffer());
      const edited = new Blob([exactEdits(text, args.edits)]);
      const digest = await hashFile(edited, signal);
      await workspace.write(args.path, edited.stream(), {
        signal,
        replace: true,
        verify: async (previous) => {
          if (
            !previous ||
            !matchingDigest(
              await hashFile(previous, signal),
              args.expected_sha256,
            )
          )
            throw new Error("文件版本已变更。");
          await renew(true);
        },
      });
      result = {
        output: JSON.stringify({
          path: args.path,
          sha256: digest.slice(7),
          bytes: edited.size,
        }),
      };
    } else if (job.tool_name === "write") {
      const args = writeArgs.parse(JSON.parse(job.arguments));
      const replace = args.mode === "overwrite";
      if (replace && !args.expected_sha256)
        throw new Error("覆盖文件需要已读的文件版本。");
      const content = new Blob([args.content], { type: "text/plain" });
      const digest = await hashFile(content, signal);
      await workspace.write(args.path, content.stream(), {
        signal,
        replace,
        verify: async (previous) => {
          if (
            replace &&
            (!previous ||
              !matchingDigest(
                await hashFile(previous, signal),
                args.expected_sha256!,
              ))
          )
            throw new Error("文件版本已变更。");
          await renew(true);
        },
      });
      result = {
        output: JSON.stringify({
          path: args.path,
          sha256: digest.slice(7),
          bytes: content.size,
        }),
      };
    } else if (job.tool_name === "transfer") {
      result = {
        output: await transfer(node, job, workspace, () => renew(true), signal),
      };
    } else {
      throw new Error("该命令不在浏览器执行节点的能力范围内。");
    }
  } catch (error) {
    result = {
      error:
        error instanceof Error
          ? error.message.slice(0, 512)
          : "浏览器执行失败。",
    };
  } finally {
    finished = true;
    clearTimeout(timer!);
  }
  const confirmCancellation = async () => {
    if (closeSignal.aborted || job.status !== "cancel_requested") return false;
    await node.finish(job, { status: "cancelled" });
    return true;
  };
  try {
    await heartbeat;
    signal.throwIfAborted();
    await node.finish(job, result);
  } catch (error) {
    if (await confirmCancellation()) return;
    if (
      signal.aborted ||
      !(error instanceof BrowserEdgeHttpError) ||
      error.status !== 409
    )
      throw error;
    // Cancel may advance the revision after the last heartbeat or while the
    // result is being posted. Only the owning claim can acknowledge it.
    job = await node.renew(job, false);
    if (!(await confirmCancellation())) throw error;
  }
}
