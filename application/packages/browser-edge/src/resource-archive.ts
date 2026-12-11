import type { BrowserReadSelection } from "./resource-read.js";

type Selection = BrowserReadSelection;
type Result = {
  view: string;
  content: unknown;
  next?: { view: string; select: Selection };
};
type Member = {
  name: string;
  size: number;
  compressed: number;
  offset: number;
  flags: number;
  method: number;
  crc: number;
  kind: "file" | "directory";
};
const utf8 = new TextDecoder("utf-8", { fatal: true });
const maxPart = 4 * 1024 * 1024;
const pageBytes = 12 * 1024;

const u16 = (data: DataView, at: number) => data.getUint16(at, true);
const u32 = (data: DataView, at: number) => data.getUint32(at, true);
const crcTable = Uint32Array.from({ length: 256 }, (_, entry) => {
  let crc = entry;
  for (let bit = 0; bit < 8; bit++)
    crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  return crc;
});
function crc32(bytes: Uint8Array) {
  let crc = 0xffffffff;
  for (const value of bytes) crc = (crc >>> 8) ^ crcTable[(crc ^ value) & 255]!;
  return ~crc >>> 0;
}

function safeName(name: string) {
  return (
    name.length > 0 &&
    name.length <= 1024 &&
    !/[:\\\u0000-\u001f\u007f]/u.test(name) &&
    name
      .replace(/\/$/u, "")
      .split("/")
      .every((part) => part !== "" && part !== "." && part !== "..")
  );
}

class Index {
  constructor(
    readonly file: File,
    readonly entries: Member[],
    readonly directoryStart: number,
    readonly signal: AbortSignal,
  ) {}

  static async open(file: File, signal: AbortSignal) {
    if (file.size > 2 * 1024 * 1024 * 1024)
      throw new Error("READ_INPUT_LIMIT: ZIP 存档超过可定位预算。");
    const tailStart = Math.max(0, file.size - 65_557);
    const tail = new DataView(await file.slice(tailStart).arrayBuffer());
    let end = tail.byteLength - 22;
    for (; end >= 0; end--)
      if (
        u32(tail, end) === 0x06054b50 &&
        end + 22 + u16(tail, end + 20) === tail.byteLength
      )
        break;
    if (end < 0) throw new Error("READ_DECODE_FAILED: ZIP 目录不存在。");
    const count = u16(tail, end + 10),
      length = u32(tail, end + 12),
      start = u32(tail, end + 16);
    if (
      count > 16_384 ||
      length > 2 * 1024 * 1024 ||
      u16(tail, end + 4) !== 0 ||
      u16(tail, end + 6) !== 0 ||
      u16(tail, end + 8) !== count ||
      start + length !== tailStart + end
    )
      throw new Error("READ_INPUT_LIMIT: ZIP 需要有界的单卷目录。");
    const central = new DataView(
      await file.slice(start, start + length).arrayBuffer(),
    );
    const entries: Member[] = [];
    let at = 0;
    for (let i = 0; i < count; i++) {
      signal.throwIfAborted();
      if (at + 46 > length || u32(central, at) !== 0x02014b50)
        throw new Error("READ_DECODE_FAILED: ZIP 中央目录已损坏。");
      const width = u16(central, at + 28),
        following =
          at + 46 + width + u16(central, at + 30) + u16(central, at + 32);
      if (following > length)
        throw new Error("READ_DECODE_FAILED: ZIP 条目超出目录。");
      const sysMode = u32(central, at + 38) >>> 16;
      let name: string | undefined;
      try {
        name = utf8.decode(new Uint8Array(central.buffer, at + 46, width));
      } catch {
        /* skipped non-UTF-8 names */
      }
      if (
        name &&
        safeName(name) &&
        ((sysMode & 0xf000) === 0 ||
          (sysMode & 0xf000) === 0x8000 ||
          (sysMode & 0xf000) === 0x4000)
      ) {
        entries.push({
          name,
          size: u32(central, at + 24),
          compressed: u32(central, at + 20),
          offset: u32(central, at + 42),
          flags: u16(central, at + 8),
          method: u16(central, at + 10),
          crc: u32(central, at + 16),
          kind: name.endsWith("/") ? "directory" : "file",
        });
      }
      at = following;
    }
    if (at !== length)
      throw new Error("READ_DECODE_FAILED: ZIP 条目计数不一致。");
    return new Index(file, entries, start, signal);
  }

  async member(name: string) {
    const matches = this.entries.filter(
      (item) => item.kind === "file" && item.name === name,
    );
    if (matches.length !== 1)
      throw new Error("READ_NOT_FOUND: ZIP 原件不唯一或不存在。");
    const entry = matches[0]!;
    if (
      entry.flags & 1 ||
      entry.size > maxPart ||
      entry.compressed > maxPart ||
      entry.offset + 30 > this.directoryStart
    )
      throw new Error("READ_INPUT_LIMIT: ZIP 成员加密或超预算。");
    const header = new DataView(
      await this.file.slice(entry.offset, entry.offset + 30).arrayBuffer(),
    );
    if (u32(header, 0) !== 0x04034b50 || u16(header, 8) !== entry.method)
      throw new Error("READ_DECODE_FAILED: ZIP 局部头与目录不一致。");
    const start = entry.offset + 30 + u16(header, 26) + u16(header, 28);
    if (start + entry.compressed > this.directoryStart)
      throw new Error("READ_DECODE_FAILED: ZIP 成员偏移在存档外。");
    const source = this.file.slice(start, start + entry.compressed);
    let bytes: Uint8Array;
    if (entry.method === 0) {
      bytes = new Uint8Array(await source.arrayBuffer());
    } else if (entry.method === 8) {
      const reader = source
        .stream()
        .pipeThrough(new DecompressionStream("deflate-raw"))
        .getReader();
      let offset = 0;
      bytes = new Uint8Array(entry.size);
      try {
        for (;;) {
          this.signal.throwIfAborted();
          const part = await reader.read();
          if (part.done) break;
          if (offset + part.value.length > bytes.length)
            throw new Error("READ_INPUT_LIMIT: ZIP 解压量超过预算。");
          bytes.set(part.value, offset);
          offset += part.value.length;
        }
      } finally {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      }
      if (offset !== bytes.length)
        throw new Error("READ_DECODE_FAILED: ZIP 成员被截断。");
    } else
      throw new Error(
        "READ_UNSUPPORTED_TYPE: 浏览器 ZIP 只支持原存和 Deflate。",
      );
    this.signal.throwIfAborted();
    if (bytes.length !== entry.size || crc32(bytes) !== entry.crc)
      throw new Error("READ_DECODE_FAILED: ZIP 成员长度或校验值不一致。");
    return bytes;
  }
}

function selectors(s: Selection, allowed: (keyof Selection)[]) {
  if (Object.keys(s).some((key) => !allowed.includes(key as keyof Selection)))
    throw new Error("READ_INVALID_SELECTION: 选择条件不适用于存档的当前视图。");
}

const nodeArray = <T>(list: ArrayLike<T>) => Array.from(list);
type XmlDoc = import("@xmldom/xmldom").Document;
type XmlElement = import("@xmldom/xmldom").Element;

async function xml(zip: Index, path: string) {
  const body = utf8.decode(await zip.member(path));
  if (/<!DOCTYPE/iu.test(body))
    throw new Error("READ_UNSUPPORTED_TYPE: 不接受外部 XML 文档类型。");
  const { DOMParser } = await import("@xmldom/xmldom");
  return new DOMParser({
    onError: () => {
      throw new Error("READ_DECODE_FAILED: Office XML 无效。");
    },
  }).parseFromString(body, "text/xml");
}

function elements(root: XmlDoc | XmlElement, name: string) {
  return nodeArray(root.getElementsByTagNameNS("*", name));
}

function text(element: XmlElement) {
  return elements(element, "t")
    .map((child) => child.textContent ?? "")
    .join("");
}

function docPage(
  paragraphs: XmlElement[],
  s: Selection,
  location: Record<string, unknown> = {},
): Result {
  const start = s.offset ?? 0,
    limit = Math.min(s.limit ?? 15, 50),
    values: string[] = [];
  if (start > paragraphs.length)
    throw new Error("READ_RANGE: 段落位置超出原件。");
  let size = 0;
  for (let at = start; at < paragraphs.length && values.length < limit; at++) {
    const value = text(paragraphs[at]!);
    const cost = new TextEncoder().encode(value).length;
    if (cost > pageBytes)
      throw new Error("READ_OUTPUT_LIMIT: 单个段落超过返回预算。");
    if (size + cost > pageBytes && values.length) break;
    size += cost;
    values.push(value);
  }
  const end = start + values.length;
  return {
    view: "text",
    content: { ...location, start_paragraph: start + 1, paragraphs: values },
    ...(end < paragraphs.length
      ? { next: { view: "text", select: { ...s, offset: end, limit } } }
      : {}),
  };
}

async function parts(zip: Index, prefix: string, index: string, tag: string) {
  const [book, rels] = await Promise.all([
    xml(zip, prefix + "/" + index),
    xml(zip, prefix + "/_rels/" + index + ".rels"),
  ]);
  const relsMap = new Map(
    elements(rels, "Relationship")
      .filter((rel) => rel.getAttribute("TargetMode") !== "External")
      .map((rel) => [rel.getAttribute("Id"), rel.getAttribute("Target")]),
  );
  const nodes = elements(book, tag);
  if (nodes.length > 512 || relsMap.size > 1024)
    throw new Error("READ_INPUT_LIMIT: Office 部件数量超预算。");
  return nodes.map((element, i) => {
    const target = relsMap.get(element.getAttribute("r:id"));
    const actual = target?.startsWith("/")
      ? target.slice(1)
      : prefix + "/" + target;
    const name = element.getAttribute("name") || String(i + 1);
    if (
      !target ||
      !safeName(actual) ||
      !actual.startsWith(
        prefix + (tag === "sheet" ? "/worksheets/" : "/slides/"),
      ) ||
      name.length > 512
    )
      throw new Error("READ_DECODE_FAILED: Office 部件路径无效。");
    return { path: actual, name };
  });
}

function excelColumn(cell: string) {
  const name = /^([A-Z]{1,3})[0-9]+$/u.exec(cell)?.[1];
  return name
    ? Array.from(name, (c) => c.charCodeAt(0) - 64).reduce(
        (n, c) => 26 * n + c,
        0,
      )
    : 0;
}

export async function readBrowserArchive(
  file: File,
  view: string,
  s: Selection,
  signal: AbortSignal,
): Promise<Result> {
  const zip = await Index.open(file, signal);
  const extension = file.name.toLowerCase().split(".").at(-1);
  if (extension === "docx") {
    if (view === "metadata") {
      selectors(s, []);
      return {
        view,
        content: { kind: "docx", available_views: ["text", "bytes"] },
      };
    }
    if (view !== "auto" && view !== "text")
      throw new Error("READ_UNSUPPORTED_VIEW: DOCX 按段落读取。");
    selectors(s, ["offset", "limit"]);
    return docPage(elements(await xml(zip, "word/document.xml"), "p"), s);
  }
  if (extension === "pptx") {
    const slides = await parts(zip, "ppt", "presentation.xml", "sldId");
    if (view === "metadata") {
      selectors(s, []);
      return {
        view,
        content: {
          kind: "pptx",
          slides: slides.length,
          available_views: ["text", "bytes"],
        },
      };
    }
    if (view !== "auto" && view !== "text")
      throw new Error("READ_UNSUPPORTED_VIEW: PPTX 按页读取。");
    selectors(s, ["page", "offset", "limit"]);
    const page = s.page ?? 1;
    const slide = slides[page - 1];
    if (!slide) throw new Error("READ_RANGE: 幻灯片不存在。");
    const result = docPage(
      elements(await xml(zip, slide.path), "p"),
      { ...s, page },
      { slide: page },
    );
    if (!result.next && slides.length > page)
      result.next = {
        view: "text",
        select: { page: page + 1, limit: s.limit },
      };
    return result;
  }
  if (extension === "xlsx") {
    const sheets = await parts(zip, "xl", "workbook.xml", "sheet");
    if (view === "metadata") {
      selectors(s, ["offset", "limit"]);
      const offset = s.offset ?? 0,
        count = Math.min(s.limit ?? 25, 50);
      if (offset > sheets.length)
        throw new Error("READ_RANGE: 查不到该工作表位置。");
      return {
        view,
        content: {
          kind: "xlsx",
          sheets: sheets.slice(offset, offset + count).map((item) => item.name),
          total_sheets: sheets.length,
        },
        ...(offset + count < sheets.length
          ? { next: { view, select: { offset: offset + count, limit: count } } }
          : {}),
      };
    }
    if (view !== "auto" && view !== "rows")
      throw new Error("READ_UNSUPPORTED_VIEW: XLSX 按行列读取。");
    selectors(s, ["sheet", "offset", "limit", "columns"]);
    const sheet = sheets.find((item) => !s.sheet || item.name === s.sheet);
    if (!sheet) throw new Error("READ_RANGE: 工作表不存在。");
    const [from, to] = s.columns ?? [1, 32];
    if (to < from || to - from >= 64 || to > 16384)
      throw new Error("READ_RANGE: 列选择超预算。");
    const shared = zip.entries.some(
      (item) => item.name === "xl/sharedStrings.xml",
    )
      ? elements(await xml(zip, "xl/sharedStrings.xml"), "si")
      : [];
    const start = s.offset ?? 0,
      count = Math.min(s.limit ?? 25, 50);
    const rows: { row: number; values: unknown[] }[] = [];
    let used = 0,
      next: number | undefined,
      prior = 0;
    for (const row of elements(await xml(zip, sheet.path), "row")) {
      signal.throwIfAborted();
      const n = Number(row.getAttribute("r") || prior + 1);
      if (!Number.isSafeInteger(n) || n <= prior || n > 1048576)
        throw new Error("READ_DECODE_FAILED: XLSX 行号无效。");
      prior = n;
      if (n <= start) continue;
      if (rows.length >= count) {
        next = n - 1;
        break;
      }
      const values: unknown[] = [];
      for (const cell of elements(row, "c")) {
        const column = excelColumn(cell.getAttribute("r") ?? "");
        if (column < from || column > to) continue;
        const kind = cell.getAttribute("t"),
          raw = elements(cell, "v")[0]?.textContent ?? "";
        let value: unknown = raw;
        if (kind === "s") {
          const index = Number(raw),
            entry = shared[index];
          if (!entry)
            throw new Error("READ_DECODE_FAILED: XLSX 字符串引用不存在。");
          value = text(entry);
        } else if (kind === "inlineStr") value = text(cell);
        else if (kind === "b") value = raw === "1";
        else if ((kind === "n" || !kind) && raw && Number.isFinite(Number(raw)))
          value = Number(raw);
        while (values.length <= column - from) values.push(null);
        values[column - from] = value;
      }
      const width = new TextEncoder().encode(JSON.stringify(values)).length;
      if (width > pageBytes)
        throw new Error("READ_OUTPUT_LIMIT: 缩小工作表列范围。");
      if (used + width > pageBytes && rows.length) {
        next = n - 1;
        break;
      }
      used += width;
      rows.push({ row: n, values });
    }
    return {
      view: "rows",
      content: {
        sheet: sheet.name,
        columns: [from, to],
        rows,
        formulas_evaluated: false,
      },
      ...(next === undefined
        ? {}
        : {
            next: {
              view: "rows",
              select: {
                sheet: sheet.name,
                columns: [from, to],
                offset: next,
                limit: count,
              },
            },
          }),
    };
  }
  if (view === "metadata") {
    selectors(s, []);
    return {
      view,
      content: {
        kind: "zip",
        entries: zip.entries.length,
        available_views: ["entries", "bytes"],
      },
    };
  }
  if (view !== "auto" && view !== "entries")
    throw new Error("READ_UNSUPPORTED_VIEW: ZIP 使用 entries。");
  selectors(s, ["offset", "limit", "entry"]);
  if (s.entry) {
    if (!safeName(s.entry))
      throw new Error("READ_INVALID_SELECTION: 指定一个确切 ZIP 成员。");
    const bytes = await zip.member(s.entry);
    let text: string | undefined;
    try {
      text = utf8.decode(bytes);
    } catch {
      /* not UTF-8 */
    }
    const offset = s.offset ?? 0;
    if (text !== undefined && !text.includes("\0")) {
      const limit = Math.min(s.limit ?? 4000, 4000);
      let skipped = 0,
        end = offset,
        textPage = "",
        encoded = 0,
        complete = true;
      for (const char of text) {
        if (skipped < offset) {
          skipped++;
          continue;
        }
        const width = char.length === 2 ? 4 : char.charCodeAt(0) < 128 ? 1 : 3;
        if (end - offset === limit || encoded + width > pageBytes) {
          complete = false;
          break;
        }
        textPage += char;
        end++;
        encoded += width;
      }
      if (skipped < offset) throw new Error("READ_RANGE: ZIP 成员文本位置不存在。");
      return {
        view: "entry",
        content: {
          member: { entry: s.entry, size_bytes: bytes.length },
          text: textPage,
          offset,
          end,
          member_complete: complete,
        },
        ...(complete ? {} : {
          next: { view: "entries", select: { entry: s.entry, offset: end, limit } },
        }),
      };
    }
    if (offset) throw new Error("READ_RANGE: 此 ZIP 成员没有文本续读。");
    return {
      view: "entry",
      content: {
        member: { entry: s.entry, size_bytes: bytes.length },
        semantic_reader_available: false,
      },
    };
  }
  const offset = s.offset ?? 0,
    limit = Math.min(s.limit ?? 25, 50);
  if (offset > zip.entries.length)
    throw new Error("READ_RANGE: ZIP 目录位置不存在。");
  const entries = [];
  let at = offset,
    bytes = 0;
  while (
    at < zip.entries.length &&
    entries.length < limit &&
    bytes < pageBytes
  ) {
    const item = zip.entries[at++]!;
    bytes += item.name.length * 4;
    entries.push({ name: item.name, kind: item.kind, size_bytes: item.size });
  }
  return {
    view: "entries",
    content: { entries, offset, order: "archive_index" },
    ...(at < zip.entries.length
      ? { next: { view: "entries", select: { offset: at, limit } } }
      : {}),
  };
}
