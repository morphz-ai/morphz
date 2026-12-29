import { sha256 } from "@noble/hashes/sha2.js";
import { z } from "zod";
import { hex } from "./identity.js";
import { BrowserWorkspace, readBrowserText } from "./workspace.js";

const inputBudget = 32 * 1024 * 1024;
const pageBudget = 24 * 1024;
const mediaBudget = 6 * 1024 * 1024;
const integer = z.number().int().nonnegative();
const selectSchema = z
  .object({
    recursive: z.boolean().optional(),
    glob: z.string().min(1).max(200).optional(),
    include_hidden: z.boolean().optional(),
    include_directories: z.boolean().optional(),
    page: integer.min(1).max(100_000).optional(),
    offset: integer.optional(),
    byte_offset: integer.optional(),
    limit: integer.min(1).max(12_000).optional(),
    at_ms: integer.optional(),
    start_ms: integer.optional(),
    end_ms: integer.optional(),
    max_frames: integer.min(1).max(6).optional(),
    track: integer.max(63).optional(),
    columns: z.tuple([integer.min(1), integer.min(1)]).optional(),
    crop: z
      .tuple([integer, integer, integer.min(1), integer.min(1)])
      .optional(),
    original: z.boolean().optional(),
    pointer: z.string().max(4096).optional(),
    entry: z.string().max(1024).optional(),
    sheet: z.string().max(512).optional(),
  })
  .strict();
export const resourceReadArgs = z
  .object({
    path: z.string().optional(),
    ref: z
      .object({
        source: z.string(),
        id: z.string(),
        revision: z.string().optional(),
      })
      .strict()
      .optional(),
    view: z
      .enum([
        "auto",
        "metadata",
        "text",
        "image",
        "frames",
        "clip",
        "bytes",
        "json",
        "entries",
        "rows",
        "ocr",
        "transcript",
      ])
      .default("auto"),
    select: selectSchema.default({}),
    cursor: z.string().max(128).optional(),
    limit: integer.min(1).max(12_000).optional(),
    approval_scope: z.string().optional(),
  })
  .strict();

export type BrowserReadSelection = z.infer<typeof selectSchema>;
type Selection = BrowserReadSelection;
type Args = z.infer<typeof resourceReadArgs>;
type Reference = { source: string; id: string; revision?: string };
type Request = {
  ref: Reference;
  view: string;
  select: Selection;
  cursor?: string;
};
type Attachment = { name: string; media_type: string; data_base64: string };

function only(select: Selection, keys: (keyof Selection)[]) {
  if (Object.keys(select).some((key) => !keys.includes(key as keyof Selection)))
    throw new Error("READ_INVALID_SELECTION: 选择条件不适用于这个视图。");
}

function observation(
  ref: Reference,
  view: string,
  content: unknown,
  next?: Request,
  attachments?: Attachment[],
) {
  const text = JSON.stringify({
    kind: "resource_read",
    ref,
    view,
    content,
    observed_at: new Date().toISOString(),
    complete: !next,
    next: next ?? null,
  });
  if (new TextEncoder().encode(text).length > 2 * pageBudget)
    throw new Error("READ_OUTPUT_LIMIT: 请缩小读取范围。");
  return attachments?.length
    ? JSON.stringify({
        _morphz_tool_result: {
          version: 1,
          text,
          model_attachments: attachments,
        },
      })
    : text;
}

function mediaAttachment(name: string, media_type: string, bytes: Uint8Array) {
  if (bytes.length > mediaBudget)
    throw new Error("READ_OUTPUT_LIMIT: 媒体字节超出预算。");
  const chunk = 24 * 1024; // Base64 groups cannot straddle blocks.
  const blocks: string[] = [];
  for (let i = 0; i < bytes.length; i += chunk)
    blocks.push(btoa(String.fromCharCode(...bytes.subarray(i, i + chunk))));
  return { name, media_type, data_base64: blocks.join("") };
}

function textWindow(text: string, offset: number, limit: number) {
  if (offset > 2_000_000) throw new Error("READ_RANGE: 文本位置超出预算。");
  let i = 0,
    bytes = 0;
  const chars: string[] = [];
  for (const c of text) {
    if (i < offset) {
      i++;
      continue;
    }
    bytes +=
      c.length === 2
        ? 4
        : c.charCodeAt(0) < 128
          ? 1
          : c.charCodeAt(0) < 2048
            ? 2
            : 3;
    if (bytes > pageBudget || chars.length === limit)
      return { text: chars.join(""), end: i, more: true };
    chars.push(c);
    i++;
  }
  if (i < offset) throw new Error("READ_RANGE: 文本位置不在范围内。");
  return { text: chars.join(""), end: i, more: false };
}

async function revision(file: File, head: Uint8Array) {
  // File is the browser-owned snapshot. The token identifies the underlying
  // file metadata and the bounded sampled bytes; it is not a whole-file CAS hash.
  const hash = sha256.create();
  hash.update(
    new TextEncoder().encode(
      JSON.stringify([file.size, file.lastModified, file.name]),
    ),
  );
  hash.update(head);
  if (file.size > head.length)
    hash.update(
      new Uint8Array(
        await file.slice(Math.max(head.length, file.size - 256)).arrayBuffer(),
      ),
    );
  return "browser-file:" + hex(hash.digest());
}

const mediaName = /\.(?:mp4|mov|m4v|webm|mkv|mp3|aac|m4a|opus|wav|ogg|flac)$/iu;
function imageType(head: Uint8Array) {
  const signature = String.fromCharCode(...head.subarray(0, 12));
  if (signature.startsWith("\x89PNG\r\n\x1a\n")) return "image/png";
  if (signature.startsWith("\xff\xd8\xff")) return "image/jpeg";
  if (signature.startsWith("GIF87a") || signature.startsWith("GIF89a"))
    return "image/gif";
  if (signature.startsWith("RIFF") && signature.slice(8) === "WEBP")
    return "image/webp";
}

export function isBrowserDirectoryRoot(path: unknown): boolean {
  return (
    path === "." ||
    path === "/workspace" ||
    (typeof path === "string" && /^\/workspace\/local\/[^/]+$/u.test(path))
  );
}

export async function readBrowserResource(
  workspace: BrowserWorkspace,
  args: Args,
  target: string,
  signal: AbortSignal,
) {
  if (!!args.path === !!args.ref)
    throw new Error("READ_INVALID: 只能选择一个文件来源。");
  if (
    args.ref &&
    args.ref.source !== "file" &&
    args.ref.source !== "workspace:" + target
  )
    throw new Error("READ_FORBIDDEN: 资源不在当前浏览器执行节点。");
  const requested = args.path ?? args.ref!.id;
  const path = requested === "." ? "/workspace" : requested;
  const ref: Reference = { source: "workspace:" + target, id: path };
  const select = { ...args.select };
  if (args.limit !== undefined) {
    if (select.limit !== undefined)
      throw new Error("READ_INVALID_SELECTION: limit 重复。");
    select.limit = args.limit;
  }
  // ZIP members and directory listings share the entries view. A view alone
  // cannot identify a directory; non-roots must pass through file resolution.
  if (isBrowserDirectoryRoot(path))
    return directory(workspace, ref, args, select, signal);
  let file: File;
  try {
    file = await workspace.file(path);
  } catch (error) {
    if (
      !["auto", "entries", "metadata"].includes(args.view) ||
      !(error instanceof DOMException) ||
      !["TypeMismatchError", "NotFoundError"].includes(error.name)
    )
      throw error;
    return directory(workspace, ref, args, select, signal);
  }
  if (args.cursor)
    throw new Error("READ_INVALID: 文件使用返回的 next，而不是目录游标。");
  const head = new Uint8Array(await file.slice(0, 512).arrayBuffer());
  ref.revision = await revision(file, head);
  if (args.ref?.revision && ref.revision !== args.ref.revision)
    throw new Error("READ_VERSION_CHANGED: 浏览器文件版本已变化。");
  signal.throwIfAborted();
  const fileMime = imageType(head);
  if (args.view === "bytes") {
    only(select, ["byte_offset", "limit"]);
    const start = select.byte_offset ?? 0,
      limit = Math.min(select.limit ?? 256, 1_024);
    if (start > file.size)
      throw new Error("READ_RANGE: 字节位置超出文件范围。");
    const bytes = new Uint8Array(
      await file.slice(start, start + limit).arrayBuffer(),
    );
    const end = start + bytes.length;
    signal.throwIfAborted();
    return observation(
      ref,
      "bytes",
      { start_byte: start, end_byte: end, hex: hex(bytes) },
      end < file.size
        ? { ref, view: "bytes", select: { byte_offset: end, limit } }
        : undefined,
    );
  }
  if (fileMime) return image(file, fileMime, ref, args.view, select, signal);
  if (String.fromCharCode(...head.subarray(0, 5)) === "%PDF-")
    return pdf(file, ref, args.view, select, signal);
  if (mediaName.test(file.name) || /^(video|audio)\//u.test(file.type))
    return media(file, ref, args.view, select, signal);
  if (
    /\.(?:zip|docx|pptx|xlsx)$/iu.test(file.name) ||
    (head[0] === 0x50 && head[1] === 0x4b && [3, 5].includes(head[2] ?? 0))
  ) {
    const { readBrowserArchive } = await import("./resource-archive.js");
    const read = await readBrowserArchive(file, args.view, select, signal);
    return observation(
      ref,
      read.view,
      read.content,
      read.next
        ? { ref, view: read.next.view, select: read.next.select }
        : undefined,
    );
  }
  if (/\.(csv|tsv)$/iu.test(file.name) && ["auto", "rows"].includes(args.view))
    return delimited(file, ref, select, signal);
  if (
    args.view === "transcript" ||
    (args.view === "auto" && /\.(srt|vtt)$/iu.test(file.name))
  )
    return subtitles(file, ref, select, signal);
  if (args.view === "metadata" || (args.view === "auto" && head.includes(0))) {
    only(select, []);
    return observation(ref, "metadata", {
      kind: "file",
      size_bytes: file.size,
      media_type: file.type || null,
      semantic_reader_available: !head.includes(0),
    });
  }
  if (args.view === "json") {
    only(select, ["pointer", "offset", "limit"]);
    if (file.size > 2 * 1024 * 1024)
      throw new Error("READ_INPUT_LIMIT: JSON 视图只接受有界输入。");
    const pointer = select.pointer ?? "";
    let value: unknown = JSON.parse(await file.text());
    if (pointer && !pointer.startsWith("/"))
      throw new Error("READ_RANGE: JSON Pointer 无效。");
    for (const raw of pointer ? pointer.slice(1).split("/") : []) {
      if (/~(?:[^01]|$)/u.test(raw))
        throw new Error("READ_RANGE: JSON Pointer 转义无效。");
      const key = raw.replaceAll("~1", "/").replaceAll("~0", "~");
      if (!value || typeof value !== "object" || !Object.hasOwn(value, key))
        throw new Error("READ_RANGE: JSON 字段不存在。");
      value = (value as Record<string, unknown>)[key];
    }
    const result = textWindow(
      JSON.stringify(value, null, 2),
      select.offset ?? 0,
      select.limit ?? 8_000,
    );
    signal.throwIfAborted();
    return observation(
      ref,
      "json",
      { ...result, pointer },
      result.more
        ? { ref, view: "json", select: { ...select, offset: result.end } }
        : undefined,
    );
  }
  if (!["auto", "text"].includes(args.view))
    throw new Error(
      "READ_UNSUPPORTED_VIEW: 当前浏览器节点不支持该格式的所选视图。",
    );
  only(select, ["byte_offset", "offset", "limit"]);
  if (select.byte_offset !== undefined) {
    const start = select.byte_offset;
    if (start > file.size)
      throw new Error("READ_RANGE: 字节位置超出文件范围。");
    const bytes = await file.slice(start, start + pageBudget + 4).arrayBuffer();
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    const text = decoder.decode(bytes, {
      stream: start + bytes.byteLength < file.size,
    });
    const page = textWindow(text, 0, select.limit ?? 8_000);
    const end = start + new TextEncoder().encode(page.text).length;
    signal.throwIfAborted();
    return observation(
      ref,
      "text",
      { text: page.text, start_byte: start, end_byte: end },
      end < file.size
        ? { ref, view: "text", select: { ...select, byte_offset: end } }
        : undefined,
    );
  }
  if (!select.offset) {
    const bytes = await file.slice(0, pageBudget + 4).arrayBuffer();
    const text = new TextDecoder("utf-8", {
      fatal: true,
      ignoreBOM: true,
    }).decode(bytes, { stream: bytes.byteLength < file.size });
    const page = textWindow(text, 0, select.limit ?? 8_000);
    const end = new TextEncoder().encode(page.text).length;
    signal.throwIfAborted();
    return observation(
      ref,
      "text",
      { text: page.text, start_byte: 0, end_byte: end },
      end < file.size
        ? { ref, view: "text", select: { ...select, byte_offset: end } }
        : undefined,
    );
  }
  const value = await readBrowserText(
    file,
    { offset: select.offset, limit: select.limit },
    signal,
  );
  return observation(
    ref,
    "text",
    value,
    value.next_offset === null
      ? undefined
      : { ref, view: "text", select: { ...select, offset: value.next_offset } },
  );
}

async function directory(
  workspace: BrowserWorkspace,
  ref: Reference,
  args: Args,
  select: Selection,
  signal: AbortSignal,
) {
  if (!["auto", "entries", "metadata"].includes(args.view))
    throw new Error("READ_UNSUPPORTED_VIEW: 目录只支持 entries 或 metadata。");
  only(
    select,
    args.view === "metadata"
      ? []
      : ["limit", "recursive", "glob", "include_hidden", "include_directories"],
  );
  const page = await workspace.readDirectory(
    ref.id,
    Math.min(select.limit ?? 25, 50),
    args.cursor,
    args.ref?.revision,
    signal,
    args.view === "metadata",
    select,
  );
  ref.revision = page.revision;
  if (args.view === "metadata")
    return observation(ref, "metadata", {
      kind: "directory",
      available_views: ["entries", "metadata"],
    });
  return observation(
    ref,
    "entries",
    {
      root: ref.id,
      glob: select.glob ?? "**/*",
      count: page.entries.length,
      truncated: !!page.cursor,
      entries: page.entries.map(({ path, kind, bytes }) => ({
        name: path.split("/").at(-1),
        path,
        kind,
        bytes,
        ref: { source: ref.source, id: ref.id + "/" + path },
      })),
      order: "source_iterator",
    },
    page.cursor
      ? { ref, view: "entries", select, cursor: page.cursor }
      : undefined,
  );
}

async function image(
  file: File,
  mime: string,
  ref: Reference,
  view: string,
  s: Selection,
  signal: AbortSignal,
) {
  if (!["auto", "image", "metadata"].includes(view))
    throw new Error(
      "READ_UNSUPPORTED_VIEW: 当前浏览器图像支持元信息、原图和裁剪。",
    );
  only(s, view === "metadata" ? [] : ["crop", "original"]);
  if (file.size > mediaBudget)
    throw new Error("READ_INPUT_LIMIT: 浏览器图像读取超出 6 MiB。");
  const bitmap = await createImageBitmap(file);
  try {
    if (bitmap.width * bitmap.height > 25_000_000)
      throw new Error("READ_IMAGE_LIMIT: 图像像素过多。");
    signal.throwIfAborted();
    if (view === "metadata")
      return observation(ref, "metadata", {
        kind: "image",
        width: bitmap.width,
        height: bitmap.height,
        media_type: mime,
      });
    if (s.crop && s.original)
      throw new Error("READ_INVALID_SELECTION: 不能同时要求原图和裁剪。");
    if (
      !s.crop &&
      (s.original || Math.max(bitmap.width, bitmap.height) <= 2_048)
    )
      return observation(
        ref,
        "image",
        { width: bitmap.width, height: bitmap.height, original: true },
        undefined,
        [
          mediaAttachment(
            file.name,
            mime,
            new Uint8Array(await file.arrayBuffer()),
          ),
        ],
      );
    const [x, y, w, h] = s.crop ?? [0, 0, bitmap.width, bitmap.height];
    if (x + w > bitmap.width || y + h > bitmap.height)
      throw new Error("READ_RANGE: 裁剪范围超出图片。");
    const scale = Math.min(1, 2048 / Math.max(w, h));
    const canvas = new OffscreenCanvas(
      Math.max(1, Math.round(w * scale)),
      Math.max(1, Math.round(h * scale)),
    );
    const ctx = canvas.getContext("2d")!;
    ctx.drawImage(bitmap, x, y, w, h, 0, 0, canvas.width, canvas.height);
    const out = await canvas.convertToBlob({ type: "image/png" });
    signal.throwIfAborted();
    return observation(
      ref,
      "image",
      {
        width: canvas.width,
        height: canvas.height,
        original: false,
        crop: s.crop,
      },
      undefined,
      [
        mediaAttachment(
          "image-preview.png",
          "image/png",
          new Uint8Array(await out.arrayBuffer()),
        ),
      ],
    );
  } finally {
    bitmap.close();
  }
}

async function pdf(
  file: File,
  ref: Reference,
  view: string,
  s: Selection,
  signal: AbortSignal,
) {
  if (!["auto", "metadata", "text", "image"].includes(view))
    throw new Error(
      "READ_UNSUPPORTED_VIEW: 当前浏览器 PDF 支持元信息、页文本和页图。",
    );
  only(
    s,
    view === "metadata"
      ? []
      : view === "image"
        ? ["page"]
        : ["page", "offset", "limit"],
  );
  const { getDocument, PDFWorker, PDFDataRangeTransport } =
    await import("pdfjs-dist");
  const pdfWorkerUrl = (await import("pdfjs-dist/build/pdf.worker.min.mjs?url"))
    .default;
  let readBytes = 0;
  let rangeFailure: ((error: unknown) => void) | undefined;
  const failed = new Promise<never>((_, reject) => {
    rangeFailure = reject;
  });
  class LocalRanges extends PDFDataRangeTransport {
    override requestDataRange(begin: number, end: number) {
      readBytes += end - begin;
      if (readBytes > inputBudget) {
        rangeFailure?.(new Error("READ_INPUT_LIMIT: PDF 随机读取超出预算。"));
        return;
      }
      void file
        .slice(begin, end)
        .arrayBuffer()
        .then((bytes) => {
          if (!signal.aborted) this.onDataRange(begin, new Uint8Array(bytes));
        })
        .catch(rangeFailure);
    }
  }
  const first = new Uint8Array(await file.slice(0, 65536).arrayBuffer());
  readBytes = first.byteLength;
  class WorkerCanvasFactory {
    create(width: number, height: number) {
      if (width * height > 25_000_000)
        throw new Error("READ_IMAGE_LIMIT: PDF 内部渲染画布超出预算。");
      const canvas = new OffscreenCanvas(width, height);
      return { canvas, context: canvas.getContext("2d") };
    }
    reset(surface: { canvas: OffscreenCanvas }, width: number, height: number) {
      if (width * height > 25_000_000)
        throw new Error("READ_IMAGE_LIMIT: PDF 内部渲染画布超出预算。");
      surface.canvas.width = width;
      surface.canvas.height = height;
    }
    destroy(surface: { canvas: OffscreenCanvas }) {
      surface.canvas.width = 0;
      surface.canvas.height = 0;
    }
  }
  const parser = new Worker(new URL(pdfWorkerUrl, globalThis.location.href), {
    type: "module",
  });
  const worker = PDFWorker.create({ port: parser });
  const base = new URL("/pdfjs/", globalThis.location.href);
  const task = getDocument({
    worker,
    CanvasFactory: WorkerCanvasFactory,
    range: new LocalRanges(file.size, first),
    disableStream: true,
    disableAutoFetch: true,
    rangeChunkSize: 65536,
    useSystemFonts: false,
    useWorkerFetch: true,
    disableFontFace: true,
    maxImageSize: 25_000_000,
    cMapUrl: new URL("cmaps/", base).href,
    cMapPacked: true,
    standardFontDataUrl: new URL("standard_fonts/", base).href,
    wasmUrl: new URL("wasm/", base).href,
  });
  const abort = () => rangeFailure?.(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  try {
    signal.throwIfAborted();
    const doc = await Promise.race([task.promise, failed]);
    if (view === "metadata")
      return observation(ref, "metadata", {
        kind: "pdf",
        pages: doc.numPages,
        available_views: ["text", "image", "bytes"],
      });
    const pageNumber = s.page ?? 1,
      page = await Promise.race([doc.getPage(pageNumber), failed]);
    if (view === "image") {
      const natural = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({
        scale: Math.min(1.5, 1536 / Math.max(natural.width, natural.height)),
      });
      const canvas = new OffscreenCanvas(
        Math.ceil(viewport.width),
        Math.ceil(viewport.height),
      );
      const canvasContext = canvas.getContext("2d");
      if (!canvasContext)
        throw new Error("READ_DECODER_UNAVAILABLE: 浏览器不能渲染 PDF。");
      const render = page.render({
        canvas: null,
        canvasContext: canvasContext as unknown as CanvasRenderingContext2D,
        viewport,
      });
      try {
        await Promise.race([render.promise, failed]);
      } finally {
        render.cancel();
      }
      const out = await canvas.convertToBlob({ type: "image/png" });
      signal.throwIfAborted();
      return observation(
        ref,
        "image",
        {
          page: pageNumber,
          width: canvas.width,
          height: canvas.height,
          derived_from: "pdf_render",
        },
        undefined,
        [
          mediaAttachment(
            "page-" + pageNumber + ".png",
            "image/png",
            new Uint8Array(await out.arrayBuffer()),
          ),
        ],
      );
    }
    const body = await Promise.race([page.getTextContent(), failed]);
    const text = body.items
      .map((item) =>
        "str" in item ? item.str + (item.hasEOL ? "\n" : " ") : "",
      )
      .join("")
      .trim();
    const result = textWindow(text, s.offset ?? 0, s.limit ?? 8_000);
    signal.throwIfAborted();
    const next = result.more
      ? {
          ref,
          view: "text",
          select: { ...s, page: pageNumber, offset: result.end },
        }
      : pageNumber < doc.numPages
        ? {
            ref,
            view: "text",
            select: { ...s, page: pageNumber + 1, offset: 0 },
          }
        : undefined;
    return observation(
      ref,
      "text",
      {
        page: pageNumber,
        ...result,
        status: text ? "extracted" : "no_text_layer_try_image",
      },
      next,
    );
  } finally {
    signal.removeEventListener("abort", abort);
    try {
      await task.destroy();
    } finally {
      worker.destroy();
      parser.terminate();
    }
  }
}

function interval(s: Selection, limit: number, endLimit: number | null) {
  if (
    s.start_ms === undefined ||
    s.end_ms === undefined ||
    s.start_ms >= s.end_ms ||
    s.end_ms > 86_400_000 ||
    s.end_ms - s.start_ms > limit ||
    (endLimit !== null && s.end_ms > endLimit)
  )
    throw new Error("READ_RANGE: 时间区间无效或超过预算。");
  return [s.start_ms, s.end_ms] as const;
}

async function media(
  file: File,
  ref: Reference,
  view: string,
  s: Selection,
  signal: AbortSignal,
) {
  if (!["auto", "metadata", "frames", "clip"].includes(view))
    throw new Error(
      "READ_UNSUPPORTED_VIEW: 当前浏览器媒体支持元信息、帧和有限片段。",
    );
  const mb = await import("mediabunny");
  let reads = 0;
  const input = new mb.Input({
    formats: [
      mb.MP4,
      mb.QTFF,
      mb.WEBM,
      mb.MATROSKA,
      mb.MP3,
      mb.WAVE,
      mb.FLAC,
      mb.OGG,
      mb.ADTS,
    ],
    source: new mb.CustomSource({
      getSize: () => file.size,
      maxCacheSize: 2 * 1024 * 1024,
      read: async (begin, end) => {
        signal.throwIfAborted();
        reads += end - begin;
        if (reads > inputBudget)
          throw new Error("READ_INPUT_LIMIT: 媒体随机读取超出预算。");
        return new Uint8Array(await file.slice(begin, end).arrayBuffer());
      },
    }),
  });
  const dispose = () => input.dispose();
  signal.addEventListener("abort", dispose, { once: true });
  try {
    signal.throwIfAborted();
    const all = await input.getTracks();
    if (all.length > 64) throw new Error("READ_INPUT_LIMIT: 媒体轨道过多。");
    const duration = await input.getDurationFromMetadata(undefined, {
      skipLiveWait: true,
    });
    const durationMs = duration === null ? null : Math.round(duration * 1000);
    const video = all.find(
      (track) =>
        track.isVideoTrack() &&
        (s.track === undefined || s.track === track.number),
    );
    const audio = all.find(
      (track) =>
        track.isAudioTrack() &&
        (video !== undefined ||
          s.track === undefined ||
          s.track === track.number),
    );
    if (view === "auto" || view === "metadata") {
      only(s, []);
      const tracks = await Promise.all(
        all.map(async (track) => ({
          index: track.number,
          kind: track.type,
          codec: await track.getCodec(),
          ...(track.isVideoTrack()
            ? {
                width: await track.getDisplayWidth(),
                height: await track.getDisplayHeight(),
              }
            : {}),
        })),
      );
      return observation(ref, "metadata", {
        kind: video ? "video" : "audio",
        duration_ms: durationMs,
        tracks,
        available_views: video
          ? ["metadata", "frames", "clip", "bytes"]
          : ["metadata", "clip", "bytes"],
        size_bytes: file.size,
      });
    }
    if (view === "frames") {
      only(s, ["at_ms", "start_ms", "end_ms", "max_frames", "track"]);
      if (!video?.isVideoTrack() || !(await video.canDecode()))
        throw new Error(
          "READ_DECODER_UNAVAILABLE: 当前浏览器没有视频轨的解码器。",
        );
      const width = await video.getDisplayWidth(),
        height = await video.getDisplayHeight();
      if (width * height > 25_000_000)
        throw new Error("READ_IMAGE_LIMIT: 视频画面的像素数超出预算。");
      let times: number[];
      if (s.at_ms !== undefined) {
        if (
          s.start_ms !== undefined ||
          s.end_ms !== undefined ||
          s.max_frames !== undefined ||
          s.at_ms >= 86_400_000 ||
          (durationMs !== null && s.at_ms >= durationMs)
        )
          throw new Error("READ_RANGE: 单帧时间无效。");
        times = [s.at_ms];
      } else {
        const [a, b] = interval(s, 120_000, durationMs),
          n = s.max_frames ?? 4;
        times = Array.from(
          { length: n },
          (_, i) => a + Math.floor(((b - a) * i) / n),
        );
      }
      const origin = await input.getFirstTimestamp();
      const sink = new mb.CanvasSink(video, {
        width: Math.max(
          1,
          Math.min(width, 1024, Math.floor((1024 * width) / height)),
        ),
        poolSize: 1,
      });
      const frames = [],
        attachments: Attachment[] = [];
      let bytes = 0;
      for (const time of times) {
        const frame = await sink.getCanvas(origin + time / 1000, {
          skipLiveWait: true,
        });
        if (!frame || !(frame.canvas instanceof OffscreenCanvas))
          throw new Error("READ_RANGE: 指定时间没有可解码画面。");
        const blob = await frame.canvas.convertToBlob({ type: "image/png" });
        signal.throwIfAborted();
        bytes += blob.size;
        if (bytes > mediaBudget)
          throw new Error("READ_OUTPUT_LIMIT: 请减少取帧数量。");
        const name = "frame-" + time + "ms.png";
        frames.push({
          name,
          track: video.number,
          requested_ms: time,
          presentation_ms: Math.round((frame.timestamp - origin) * 1000),
          width: frame.canvas.width,
          height: frame.canvas.height,
        });
        attachments.push(
          mediaAttachment(
            name,
            "image/png",
            new Uint8Array(await blob.arrayBuffer()),
          ),
        );
      }
      return observation(
        ref,
        "frames",
        {
          frames,
          sampled: true,
          timeline_origin: "first_media_timestamp",
          source_start_seconds: origin,
        },
        undefined,
        attachments,
      );
    }
    only(s, ["start_ms", "end_ms", "track"]);
    const [start, end] = interval(s, 10_000, durationMs);
    if (!video && !audio)
      throw new Error("READ_NO_TRACK: 找不到指定音轨或视频轨。");
    const output = new mb.Output({
      format: video ? new mb.WebMOutputFormat() : new mb.WavOutputFormat(),
      target: new mb.BufferTarget(),
    });
    const origin = await input.getFirstTimestamp();
    const conversion = await mb.Conversion.init({
      input,
      output,
      trim: { start: origin + start / 1000, end: origin + end / 1000 },
      tags: {},
      showWarnings: false,
      video: (track) =>
        track === video
          ? { codec: "vp8", width: 640, bitrate: 500_000 }
          : { discard: true },
      audio: (track) =>
        track === audio
          ? video
            ? { codec: "opus", bitrate: 64_000 }
            : { codec: "pcm-s16", sampleRate: 16_000, numberOfChannels: 1 }
          : { discard: true },
    });
    if (
      !conversion.isValid ||
      (video && !conversion.utilizedTracks.includes(video)) ||
      (audio && !conversion.utilizedTracks.includes(audio))
    )
      throw new Error(
        "READ_DECODER_UNAVAILABLE: 浏览器缺少输出短片或音频所需的编解码器。",
      );
    const cancel = () => {
      void conversion.cancel().catch(() => {});
    };
    signal.addEventListener("abort", cancel, { once: true });
    try {
      signal.throwIfAborted();
      await conversion.execute();
    } finally {
      signal.removeEventListener("abort", cancel);
    }
    signal.throwIfAborted();
    const out = output.target.buffer;
    if (!out?.byteLength || out.byteLength > mediaBudget)
      throw new Error("READ_OUTPUT_LIMIT: 媒体片段不可用或超出预算。");
    const mime = video ? "video/webm" : "audio/wav";
    const observed = new mb.Input({
      formats: [mb.WEBM, mb.WAVE],
      source: new mb.BufferSource(out),
    });
    try {
      const options = { skipLiveWait: true };
      const actual =
        (await observed.getDurationFromMetadata(undefined, options)) ??
        (await observed.computeDuration(undefined, options));
      return observation(
        ref,
        "clip",
        {
          requested: { start_ms: start, end_ms: end },
          output_duration_ms:
            actual === null ? null : Math.round(actual * 1000),
          contains_audio: !!audio,
          contains_video: !!video,
          media_type: mime,
        },
        undefined,
        [
          mediaAttachment(
            video ? "clip.webm" : "clip.wav",
            mime,
            new Uint8Array(out),
          ),
        ],
      );
    } finally {
      observed.dispose();
    }
  } finally {
    signal.removeEventListener("abort", dispose);
    input.dispose();
  }
}

async function delimited(
  file: File,
  ref: Reference,
  s: Selection,
  signal: AbortSignal,
) {
  only(s, ["offset", "byte_offset", "limit", "columns"]);
  const start = s.byte_offset ?? 0,
    first = s.offset ?? 0,
    cap = Math.min(s.limit ?? 25, 50);
  if (start > file.size || first > 250_000)
    throw new Error("READ_RANGE: 表格起点超出范围。");
  if ((start === 0) !== (first === 0))
    throw new Error("READ_RANGE: 浏览器表格续读须使用返回的行和字节位置。");
  if (start > 0) {
    const boundary = new Uint8Array(
      await file.slice(start - 1, start).arrayBuffer(),
    )[0];
    if (boundary !== 10 && boundary !== 13)
      throw new Error("READ_RANGE: 字节位置不是表格行边界。");
  }
  const [from, to] = s.columns ?? [1, 32];
  if (to < from || to - from >= 64 || to > 16_384)
    throw new Error("READ_RANGE: 表格列范围超出预算。");
  const end = Math.min(file.size, start + 1024 * 1024);
  const bytes = new Uint8Array(await file.slice(start, end).arrayBuffer());
  signal.throwIfAborted();
  const delimiter = file.name.toLowerCase().endsWith(".tsv") ? 9 : 44;
  const utf8 = new TextDecoder("utf-8", { fatal: true });
  const rows: { row: number; values: string[] }[] = [];
  let columns: string[] = [],
    field: number[] = [],
    quoted = false,
    col = 1,
    record = first,
    nextByte = start,
    used = 0,
    more = false,
    rowStart = 0,
    fieldStart = true,
    afterQuote = false;
  const cell = () => {
    if (col >= from && col <= to)
      columns.push(utf8.decode(Uint8Array.from(field)));
    field = [];
    col++;
    fieldStart = true;
    afterQuote = false;
  };
  for (let i = 0; i <= bytes.length; i++) {
    const byte = bytes[i];
    if (byte === undefined && (end < file.size || i === rowStart)) break;
    if (byte === 34) {
      if (quoted && bytes[i + 1] === 34) {
        if (col >= from && col <= to) field.push(34);
        i++;
      } else if (quoted) {
        quoted = false;
        afterQuote = true;
      } else if (fieldStart && !afterQuote) {
        quoted = true;
        fieldStart = false;
      } else throw new Error("READ_DECODE_FAILED: 表格字段引号不合法。");
      continue;
    }
    if (quoted && byte === undefined)
      throw new Error("READ_DECODE_FAILED: 表格字段引号未闭合。");
    if (!quoted && byte === delimiter) {
      cell();
      continue;
    }
    if (!quoted && (byte === undefined || byte === 10 || byte === 13)) {
      if (byte === 13 && bytes[i + 1] === 10) i++;
      cell();
      const n = JSON.stringify(columns).length * 4;
      if (rows.length === cap || (used + n > pageBudget && rows.length)) {
        more = true;
        break;
      }
      if (n > pageBudget)
        throw new Error("READ_OUTPUT_LIMIT: 请缩小表格列范围。");
      rows.push({ row: ++record, values: columns });
      used += n;
      columns = [];
      col = 1;
      nextByte = start + Math.min(i + 1, bytes.length);
      rowStart = i + 1;
      continue;
    }
    if (afterQuote)
      throw new Error("READ_DECODE_FAILED: 表格字段引号后有额外内容。");
    fieldStart = false;
    if (byte !== undefined && col >= from && col <= to) field.push(byte);
    if (field.length > pageBudget)
      throw new Error("READ_OUTPUT_LIMIT: 表格字段超过字节预算。");
  }
  if (end < file.size && !rows.length)
    throw new Error("READ_INPUT_LIMIT: 单行超过浏览器读取预算。");
  return observation(
    ref,
    "rows",
    { rows, columns: [from, to] },
    more || nextByte < file.size
      ? {
          ref,
          view: "rows",
          select: { ...s, offset: record, byte_offset: nextByte },
        }
      : undefined,
  );
}

async function subtitles(
  file: File,
  ref: Reference,
  s: Selection,
  signal: AbortSignal,
) {
  only(s, ["start_ms", "end_ms", "offset", "limit"]);
  if (file.size > 2 * 1024 * 1024)
    throw new Error("READ_INPUT_LIMIT: 字幕文件过大。");
  const text = await file.text();
  signal.throwIfAborted();
  const ms = (a: string) => {
    const parts = a.replace(",", ".").split(":").map(Number);
    return Math.round(parts.reduce((n, x) => 60 * n + x, 0) * 1000);
  };
  const offset = s.offset ?? 0,
    limit = Math.min(s.limit ?? 25, 50);
  const cues = [];
  let visible = 0,
    used = 0,
    more = false;
  for (const block of text.split(/\r?\n\r?\n/u)) {
    const lines = block.split(/\r?\n/u);
    const i = lines.findIndex((line) => line.includes(" --> "));
    const match =
      i < 0
        ? undefined
        : lines[i]?.match(
            /^(\d{1,3}:\d{2}(?::\d{2})?[.,]\d{3}) --> (\d{1,3}:\d{2}(?::\d{2})?[.,]\d{3})/u,
          );
    if (!match) continue;
    const a = ms(match[1]!),
      b = ms(match[2]!);
    if (a >= b || b <= (s.start_ms ?? 0) || a >= (s.end_ms ?? Infinity))
      continue;
    if (visible++ < offset) continue;
    const body = lines.slice(i + 1).join("\n"),
      n = new TextEncoder().encode(body).length;
    if (cues.length >= limit || (used + n > pageBudget / 2 && cues.length)) {
      more = true;
      break;
    }
    if (n > pageBudget / 2)
      throw new Error("READ_OUTPUT_LIMIT: 单条字幕超出预算。");
    cues.push({ start_ms: a, end_ms: b, text: body });
    used += n;
  }
  return observation(
    ref,
    "transcript",
    { cues, generated: false, source: "subtitle_file" },
    more
      ? {
          ref,
          view: "transcript",
          select: { ...s, offset: offset + cues.length },
        }
      : undefined,
  );
}
