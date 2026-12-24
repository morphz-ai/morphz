import { posix, extname } from "node:path";
import { fileURLToPath } from "node:url";
import { resolve, dirname } from "node:path";
import {
  DOMParser,
  type Document as XmlDocument,
  type Element as XmlElement,
} from "@xmldom/xmldom";
import { fromBuffer, type Entry, type ZipFile } from "yauzl";
import mammoth from "mammoth";
import sanitizeHtml from "sanitize-html";
import {
  parse,
  parseFragment,
  serialize,
  type DefaultTreeAdapterMap,
} from "parse5";
import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import { toHast } from "mdast-util-to-hast";
import { toHtml } from "hast-util-to-html";

export type ParsedTocNode = {
  title: string;
  level: number;
  sectionId: string;
  anchor?: string;
  pageNumber?: number;
};

export type ParsedBookSection = {
  sectionId: string;
  parentSectionId?: string;
  level: number;
  title: string;
  pageNumber?: number;
  html: string;
  plainText: string;
  charCount: number;
};

export type ParsedBookFormat =
  | "epub"
  | "pdf"
  | "txt"
  | "markdown"
  | "html"
  | "docx";

export type ParsedBook = {
  title: string;
  author: string;
  language: string;
  edition: string;
  format: ParsedBookFormat;
  coverDataUrl?: string;
  pageCount: number;
  hasTextLayer: boolean;
  totalChars: number;
  toc: ParsedTocNode[];
  sections: ParsedBookSection[];
};

const MAX_ARCHIVE_ENTRIES = 20_000;
const MAX_ARCHIVE_ENTRY_BYTES = 16 * 1024 * 1024;
const MAX_ARCHIVE_EXPANDED_BYTES = 512 * 1024 * 1024;
const MAX_INLINE_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_COVER_BYTES = 512 * 1024;
const HEADINGLESS_CHUNK_CHARS = 30_000;

type HtmlNode = DefaultTreeAdapterMap["node"];
type HtmlElement = DefaultTreeAdapterMap["element"];

function escapeHtml(input: string): string {
  return input.replace(
    /[&<>"']/g,
    (ch) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      })[ch]!,
  );
}

function getAttr(node: HtmlNode, name: string): string | undefined {
  if (!("attrs" in node) || !Array.isArray(node.attrs)) return undefined;
  return node.attrs.find((attr) => attr.name === name)?.value;
}

function htmlText(node: HtmlNode): string {
  if (node.nodeName === "#text") {
    return (node as DefaultTreeAdapterMap["textNode"]).value;
  }
  return "childNodes" in node ? node.childNodes.map(htmlText).join("") : "";
}

function separateBlocks(node: HtmlNode): void {
  if (!("childNodes" in node)) return;
  for (let index = 0; index < node.childNodes.length; index++) {
    const child = node.childNodes[index]!;
    separateBlocks(child);
    if (
      /^(p|div|section|article|h[1-6]|br|hr|blockquote|pre|ul|ol|li|table|tr|aside|figure|figcaption)$/.test(
        child.nodeName,
      )
    ) {
      const next = node.childNodes[index + 1];
      if (
        !next ||
        next.nodeName !== "#text" ||
        !(next as DefaultTreeAdapterMap["textNode"]).value.startsWith("\n")
      ) {
        node.childNodes.splice(++index, 0, {
          nodeName: "#text",
          value: "\n",
          parentNode: node,
        });
      }
    }
  }
}

export function sanitizeSectionHtml(
  sectionId: string,
  title: string,
  html: string,
  meta?: { parentSectionId?: string; level?: number; pageNumber?: number },
): ParsedBookSection {
  const clean = sanitizeHtml(html, {
    allowedTags: [
      "p",
      "div",
      "section",
      "article",
      "aside",
      "header",
      "footer",
      "figure",
      "figcaption",
      "h1",
      "h2",
      "h3",
      "h4",
      "h5",
      "h6",
      "strong",
      "em",
      "b",
      "i",
      "u",
      "s",
      "small",
      "mark",
      "sub",
      "sup",
      "ruby",
      "rt",
      "rp",
      "br",
      "hr",
      "blockquote",
      "pre",
      "code",
      "ul",
      "ol",
      "li",
      "dl",
      "dt",
      "dd",
      "table",
      "thead",
      "tbody",
      "tfoot",
      "tr",
      "th",
      "td",
      "caption",
      "a",
      "img",
      "span",
    ],
    allowedAttributes: {
      a: ["href", "id", "role", "epub:type", "data-noteref", "title"],
      aside: ["id", "role", "epub:type"],
      section: ["id", "role", "epub:type"],
      div: ["id", "role", "epub:type"],
      img: ["src", "alt", "width", "height"],
      "*": ["id"],
      td: ["colspan", "rowspan"],
      th: ["colspan", "rowspan"],
    },
    allowedSchemes: [],
    allowedSchemesByTag: { img: ["data"] },
    allowProtocolRelative: false,
    nonTextTags: [
      "style",
      "script",
      "textarea",
      "option",
      "iframe",
      "object",
      "embed",
      "svg",
      "math",
      "form",
    ],
    transformTags: {
      a: (_tag, attrs): sanitizeHtml.Tag => {
        const href = attrs.href ?? "";
        const isInternal = href.startsWith("#");
        const isNoteref =
          attrs["epub:type"] === "noteref" ||
          attrs.role === "doc-noteref" ||
          attrs["data-noteref"] === "true";
        return {
          tagName: "a",
          attribs: {
            ...(attrs.id ? { id: attrs.id } : {}),
            ...(isInternal ? { href } : {}),
            ...(attrs.title ? { title: attrs.title.slice(0, 500) } : {}),
            ...(isNoteref ? { "data-noteref": "true", role: "doc-noteref" } : {}),
            ...(attrs["epub:type"] ? { "epub:type": attrs["epub:type"] } : {}),
          },
        };
      },
      img: (_tag, attrs): sanitizeHtml.Tag => {
        const src = attrs.src ?? "";
        if (
          /^data:image\/(png|jpeg|gif|webp|svg\+xml);base64,[a-z0-9+/=]+$/i.test(
            src,
          ) &&
          !/svg\+xml/i.test(src) &&
          src.length < 6_000_000
        ) {
          return {
            tagName: "img",
            attribs: {
              src,
              alt: (attrs.alt ?? "").slice(0, 500),
              ...(attrs.width ? { width: attrs.width } : {}),
              ...(attrs.height ? { height: attrs.height } : {}),
            },
          };
        }
        return {
          tagName: "span",
          attribs: {},
          text: attrs.alt ? `[图片：${attrs.alt.slice(0, 200)}]` : "[图片]",
        };
      },
    },
  });
  const dom = parseFragment(clean);
  separateBlocks(dom);
  const plainText = htmlText(dom);
  return {
    sectionId,
    ...(meta?.parentSectionId ? { parentSectionId: meta.parentSectionId } : {}),
    level: Math.max(1, Math.min(4, meta?.level ?? 1)),
    title: title.replace(/\s+/g, " ").trim().slice(0, 200) || "正文",
    ...(meta?.pageNumber !== undefined ? { pageNumber: meta.pageNumber } : {}),
    html: serialize(dom),
    plainText,
    charCount: plainText.length,
  };
}

/** Smart text decoder supporting UTF-8 BOM, UTF-16LE/BE, strict UTF-8, and GB18030/GBK fallback. */
export function decodeTextBytes(bytes: Buffer): string {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(3));
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder("utf-16le", { fatal: false }).decode(bytes.subarray(2));
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder("utf-16be", { fatal: false }).decode(bytes.subarray(2));
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    try {
      return new TextDecoder("gb18030", { fatal: false }).decode(bytes);
    } catch {
      return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    }
  }
}

function parseXmlStrict(bytes: Buffer): XmlDocument {
  const source = decodeTextBytes(bytes);
  if (/<!ENTITY/i.test(source)) {
    throw new Error("文档包含不安全的 XML 实体。");
  }
  return new DOMParser({
    onError: (level) => {
      if (level !== "warning") throw new Error("Invalid XML");
    },
  }).parseFromString(source, "application/xml");
}

function elementsByLocalName(
  root: XmlDocument | XmlElement,
  localName: string,
): XmlElement[] {
  return Array.from(root.getElementsByTagNameNS("*", localName));
}

function childElements(node: XmlElement, localName?: string): XmlElement[] {
  const result: XmlElement[] = [];
  for (let i = 0; i < node.childNodes.length; i++) {
    const child = node.childNodes[i] as XmlElement;
    if (child.nodeType !== 1) continue;
    if (!localName || child.localName === localName || child.nodeName === localName) {
      result.push(child);
    }
  }
  return result;
}

function resolveArchivePath(base: string, relative: string): string {
  const raw = relative.split("#")[0]?.split("?")[0] ?? "";
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    decoded = raw;
  }
  if (!decoded || /[\\\0]|^[a-z]+:|^\//i.test(decoded)) {
    throw new Error("电子书内部路径无效。");
  }
  const normalized = posix.normalize(posix.join(posix.dirname(base), decoded));
  if (normalized === ".." || normalized.startsWith("../")) {
    throw new Error("电子书资源路径越界。");
  }
  return normalized;
}

async function openZipArchive(bytes: Buffer) {
  const zip = await new Promise<ZipFile>((resolveZip, rejectZip) =>
    fromBuffer(
      bytes,
      {
        lazyEntries: true,
        autoClose: false,
        strictFileNames: false,
        validateEntrySizes: true,
      },
      (err, file) => (err || !file ? rejectZip(err ?? new Error("无法打开压缩包")) : resolveZip(file)),
    ),
  );
  const entries = new Map<string, Entry>();
  try {
    await new Promise<void>((resolveAll, rejectAll) => {
      let expanded = 0;
      zip
        .on("error", rejectAll)
        .on("end", resolveAll)
        .on("entry", (entry: Entry) => {
          expanded += entry.uncompressedSize;
          if (
            entries.size >= MAX_ARCHIVE_ENTRIES ||
            expanded > MAX_ARCHIVE_EXPANDED_BYTES ||
            entry.uncompressedSize > MAX_ARCHIVE_ENTRY_BYTES ||
            entry.isEncrypted() ||
            ((entry.externalFileAttributes >>> 16) & 0xf000) === 0xa000
          ) {
            rejectAll(new Error("压缩包超出安全限制或已加密。"));
            return;
          }
          const name = entry.fileName.replace(/\\/g, "/");
          if (!entries.has(name)) {
            entries.set(name, entry);
          }
          zip.readEntry();
        });
      zip.readEntry();
    });
  } catch (err) {
    zip.close();
    throw err;
  }
  return {
    entries,
    async read(entryPath: string): Promise<Buffer> {
      const entry =
        entries.get(entryPath) ??
        entries.get(entryPath.replace(/^\/+/, ""));
      if (!entry) throw new Error(`缺少压缩包条目：${entryPath}`);
      return new Promise<Buffer>((resolveBuf, rejectBuf) => {
        zip.openReadStream(entry, (err, stream) => {
          if (err || !stream) {
            rejectBuf(err ?? new Error("读取压缩包条目失败。"));
            return;
          }
          const chunks: Buffer[] = [];
          let total = 0;
          stream.on("data", (chunk: Buffer) => {
            total += chunk.length;
            if (total > MAX_ARCHIVE_ENTRY_BYTES) {
              stream.destroy(new Error("条目超过大小限制。"));
              return;
            }
            chunks.push(chunk);
          });
          stream.on("error", rejectBuf);
          stream.on("end", () => resolveBuf(Buffer.concat(chunks)));
        });
      });
    },
    close() {
      zip.close();
    },
  };
}

function classifyTextHeading(line: string): { level: number; title: string } | null {
  const trimmed = line.replace(/^[\s\u3000]+|[\s\u3000]+$/g, "");
  if (!trimmed || trimmed.length > 64) return null;
  // Classical & modern volume / part markers (level 1)
  if (/^卷[零一二三四五六七八九十百千万〇0-9]+(?:\s+.*)?$/.test(trimmed)) {
    return { level: 1, title: trimmed };
  }
  if (/^第[零一二三四五六七八九十百千万〇0-9]+[卷部篇册](?:\s+.*)?$/.test(trimmed)) {
    return { level: 1, title: trimmed };
  }
  if (/^(?:Part|Book|Volume|Vol\.)\s+[0-9IVXLCDM]+(?:[\s:.\-–—].*)?$/i.test(trimmed)) {
    return { level: 1, title: trimmed };
  }
  if (/^(?:序言|前言|自序|引子|楔子|尾声|后记|附录|总序|题记|跋|凡例)(?:[\s:：].*)?$/.test(trimmed)) {
    return { level: 1, title: trimmed };
  }
  // Chapter / section markers (level 2)
  if (/^第[零一二三四五六七八九十百千万〇0-9]+[回章节幕](?:[\s:：.\-–—].*)?$/.test(trimmed)) {
    return { level: 2, title: trimmed };
  }
  if (/^Chapter\s+[0-9IVXLCDM]+(?:[\s:.\-–—].*)?$/i.test(trimmed)) {
    return { level: 2, title: trimmed };
  }
  return null;
}

function parseTxtBook(titleFallback: string, bytes: Buffer): ParsedBook {
  const raw = decodeTextBytes(bytes).replace(/\r\n?/g, "\n");
  const lines = raw.split("\n");
  const nonEmptyLines = lines.filter((l) => l.trim().length > 0).length;
  const blankLineBreaks = raw.split(/\n{2,}/).filter((p) => p.trim().length > 0).length;
  const useSingleNewline =
    nonEmptyLines > 4 && blankLineBreaks < Math.max(2, nonEmptyLines * 0.25);

  const paragraphs: string[] = [];
  if (useSingleNewline) {
    for (const line of lines) {
      const cleaned = line.replace(/^[\s\u3000]+|[\s\u3000]+$/g, "");
      if (cleaned) paragraphs.push(cleaned);
    }
  } else {
    for (const block of raw.split(/\n{2,}/)) {
      const cleaned = block
        .split("\n")
        .map((l) => l.replace(/^[\s\u3000]+|[\s\u3000]+$/g, ""))
        .filter(Boolean)
        .join("\n");
      if (cleaned) paragraphs.push(cleaned);
    }
  }

  type Group = {
    title: string;
    level: number;
    parentIdx?: number;
    paragraphs: string[];
  };

  const groups: Group[] = [];
  let currentLevel1Idx: number | undefined;
  let active: Group = { title: titleFallback || "正文", level: 1, paragraphs: [] };
  let detectedHeadings = 0;

  for (const para of paragraphs) {
    const firstLine = para.includes("\n") ? para.split("\n")[0]! : para;
    const isSingleParaHeading =
      !para.includes("\n") && classifyTextHeading(firstLine);
    if (isSingleParaHeading) {
      detectedHeadings++;
      if (active.paragraphs.length > 0 || detectedHeadings > 1) {
        groups.push(active);
      }
      const nextGroup: Group = {
        title: isSingleParaHeading.title,
        level: isSingleParaHeading.level,
        ...(isSingleParaHeading.level > 1 && currentLevel1Idx !== undefined
          ? { parentIdx: currentLevel1Idx }
          : {}),
        paragraphs: [],
      };
      if (isSingleParaHeading.level === 1) {
        currentLevel1Idx = groups.length;
      }
      active = nextGroup;
    } else {
      active.paragraphs.push(para);
    }
  }
  if (active.paragraphs.length > 0 || groups.length === 0) {
    groups.push(active);
  }

  const sections: ParsedBookSection[] = [];
  const toc: ParsedTocNode[] = [];
  let totalChars = 0;

  if (detectedHeadings === 0) {
    // Chunk headingless long texts cleanly at paragraph boundaries (~30K chars per section).
    let chunkParas: string[] = [];
    let chunkChars = 0;
    let chunkIdx = 1;
    const flushChunk = () => {
      if (!chunkParas.length) return;
      const sectionId = `sec-${chunkIdx}`;
      const title =
        paragraphs.length > 0 && chunkChars > 0
          ? `第 ${chunkIdx} 部分`
          : titleFallback || "正文";
      const html = chunkParas
        .map((p) => `<p>${escapeHtml(p).replace(/\n/g, "<br/>")}</p>`)
        .join("\n");
      const sec = sanitizeSectionHtml(sectionId, title, html, { level: 1 });
      sections.push(sec);
      toc.push({ title: sec.title, level: 1, sectionId });
      totalChars += sec.charCount;
      chunkParas = [];
      chunkChars = 0;
      chunkIdx++;
    };
    for (const para of paragraphs) {
      if (chunkChars > 0 && chunkChars + para.length > HEADINGLESS_CHUNK_CHARS) {
        flushChunk();
      }
      chunkParas.push(para);
      chunkChars += para.length;
    }
    flushChunk();
  } else {
    const groupToSectionId = new Map<number, string>();
    for (let i = 0; i < groups.length; i++) {
      const group = groups[i]!;
      const sectionId = `sec-${i + 1}`;
      groupToSectionId.set(i, sectionId);
      const parentSectionId =
        group.parentIdx !== undefined
          ? groupToSectionId.get(group.parentIdx)
          : undefined;
      const html = group.paragraphs
        .map((p) => `<p>${escapeHtml(p).replace(/\n/g, "<br/>")}</p>`)
        .join("\n");
      const sec = sanitizeSectionHtml(sectionId, group.title, html, {
        level: group.level,
        ...(parentSectionId ? { parentSectionId } : {}),
      });
      sections.push(sec);
      toc.push({ title: sec.title, level: group.level, sectionId });
      totalChars += sec.charCount;
    }
  }

  return {
    title: titleFallback || "未命名书籍",
    author: "",
    language: /[\u4e00-\u9fff]/.test(raw.slice(0, 2000)) ? "zh" : "en",
    edition: "",
    format: "txt",
    pageCount: sections.length,
    hasTextLayer: totalChars > 0,
    totalChars,
    toc,
    sections,
  };
}

function splitHtmlIntoSections(
  html: string,
  fallbackTitle: string,
): { sections: ParsedBookSection[]; toc: ParsedTocNode[]; totalChars: number } {
  const fragment = parseFragment(html);
  const topNodes = fragment.childNodes;
  type Bucket = { title: string; level: number; nodes: HtmlNode[]; parentIdx?: number };
  const buckets: Bucket[] = [];
  let currentLevel1Idx: number | undefined;
  let current: Bucket = { title: fallbackTitle || "正文", level: 1, nodes: [] };
  let sawHeading = false;

  for (const node of topNodes) {
    const match = /^h([1-3])$/i.exec(node.nodeName);
    if (match) {
      const level = Number(match[1]);
      const headingText = htmlText(node).replace(/\s+/g, " ").trim();
      if (current.nodes.length > 0 || sawHeading) {
        buckets.push(current);
      }
      sawHeading = true;
      const next: Bucket = {
        title: headingText || fallbackTitle || "章节",
        level,
        nodes: [node],
        ...(level > 1 && currentLevel1Idx !== undefined
          ? { parentIdx: currentLevel1Idx }
          : {}),
      };
      if (level === 1) currentLevel1Idx = buckets.length;
      current = next;
    } else {
      current.nodes.push(node);
    }
  }
  if (current.nodes.length > 0 || buckets.length === 0) {
    buckets.push(current);
  }

  const sections: ParsedBookSection[] = [];
  const toc: ParsedTocNode[] = [];
  const idxToId = new Map<number, string>();
  let totalChars = 0;

  for (let i = 0; i < buckets.length; i++) {
    const b = buckets[i]!;
    const sectionId = `sec-${i + 1}`;
    idxToId.set(i, sectionId);
    const parentSectionId =
      b.parentIdx !== undefined ? idxToId.get(b.parentIdx) : undefined;
    const rawHtml = b.nodes
      .map((n) =>
        serialize({ nodeName: "#document-fragment", childNodes: [n] } as DefaultTreeAdapterMap["documentFragment"]),
      )
      .join("");
    const sec = sanitizeSectionHtml(sectionId, b.title, rawHtml, {
      level: b.level,
      ...(parentSectionId ? { parentSectionId } : {}),
    });
    if (sec.plainText.trim() || /<img\s/i.test(sec.html) || buckets.length === 1) {
      sections.push(sec);
      toc.push({ title: sec.title, level: b.level, sectionId });
      totalChars += sec.charCount;
    }
  }

  if (sections.length === 0) {
    const sec = sanitizeSectionHtml("sec-1", fallbackTitle || "正文", html, { level: 1 });
    return {
      sections: [sec],
      toc: [{ title: sec.title, level: 1, sectionId: sec.sectionId }],
      totalChars: sec.charCount,
    };
  }
  return { sections, toc, totalChars };
}

function parseHtml5Fallback(bytes: Buffer): {
  bodyHtml: string;
  heading?: string;
} {
  const doc = parse(decodeTextBytes(bytes));
  const findFirst = (node: HtmlNode, tagName: string): HtmlElement | undefined => {
    if (node.nodeName === tagName) return node as HtmlElement;
    if ("childNodes" in node) {
      for (const child of node.childNodes) {
        const found = findFirst(child, tagName);
        if (found) return found;
      }
    }
    return undefined;
  };
  const body = findFirst(doc, "body");
  const h1 = findFirst(body ?? doc, "h1") ?? findFirst(body ?? doc, "h2");
  return {
    bodyHtml: body ? serialize(body) : serialize(doc),
    heading: h1 ? htmlText(h1).replace(/\s+/g, " ").trim() : undefined,
  };
}

function imageMimeForPath(path: string): string | undefined {
  const ext = extname(path).slice(1).toLowerCase();
  const map: Record<string, string> = {
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
    webp: "image/webp",
  };
  return map[ext];
}

function extractNavTocRecursive(
  olNode: HtmlNode,
  basePath: string,
  sectionPaths: Map<string, string>,
  level: number,
  out: ParsedTocNode[],
): void {
  if (!("childNodes" in olNode)) return;
  for (const child of olNode.childNodes) {
    if (child.nodeName !== "li" || !("childNodes" in child)) continue;
    const anchor = child.childNodes.find((c) => c.nodeName === "a");
    if (anchor) {
      const href = getAttr(anchor, "href") ?? "";
      const label = htmlText(anchor).replace(/\s+/g, " ").trim();
      if (href && label) {
        try {
          const resolved = resolveArchivePath(basePath, href);
          const sectionId = sectionPaths.get(resolved);
          const frag = href.includes("#") ? href.split("#")[1] : undefined;
          if (sectionId) {
            out.push({
              title: label.slice(0, 200),
              level: Math.min(4, level),
              sectionId,
              ...(frag ? { anchor: frag } : {}),
            });
          }
        } catch {
          /* skip invalid toc href */
        }
      }
    }
    const subOl = child.childNodes.find((c) => c.nodeName === "ol");
    if (subOl) {
      extractNavTocRecursive(subOl, basePath, sectionPaths, level + 1, out);
    }
  }
}

function extractNcxTocRecursive(
  parentEl: XmlElement,
  basePath: string,
  sectionPaths: Map<string, string>,
  level: number,
  out: ParsedTocNode[],
): void {
  for (const navPoint of childElements(parentEl, "navPoint")) {
    const labelEl = childElements(navPoint, "navLabel")[0];
    const textEl = labelEl ? childElements(labelEl, "text")[0] : undefined;
    const contentEl = childElements(navPoint, "content")[0];
    const src = contentEl?.getAttribute("src") ?? "";
    const label = textEl?.textContent?.replace(/\s+/g, " ").trim() ?? "";
    if (src && label) {
      try {
        const resolved = resolveArchivePath(basePath, src);
        const sectionId = sectionPaths.get(resolved);
        const frag = src.includes("#") ? src.split("#")[1] : undefined;
        if (sectionId) {
          out.push({
            title: label.slice(0, 200),
            level: Math.min(4, level),
            sectionId,
            ...(frag ? { anchor: frag } : {}),
          });
        }
      } catch {
        /* skip invalid ncx src */
      }
    }
    extractNcxTocRecursive(navPoint, basePath, sectionPaths, level + 1, out);
  }
}

async function parseEpubBook(titleFallback: string, bytes: Buffer): Promise<ParsedBook> {
  const archive = await openZipArchive(bytes);
  try {
    const containerXml = parseXmlStrict(await archive.read("META-INF/container.xml"));
    const rootfile = elementsByLocalName(containerXml, "rootfile")[0];
    const packagePath = rootfile?.getAttribute("full-path");
    if (!packagePath) throw new Error("EPUB 缺少 package 文件路径。");

    const pkgXml = parseXmlStrict(await archive.read(packagePath));
    const title =
      elementsByLocalName(pkgXml, "title")[0]?.textContent?.trim() ||
      titleFallback ||
      "未命名电子书";
    const author =
      elementsByLocalName(pkgXml, "creator")[0]?.textContent?.trim() ?? "";
    const language =
      elementsByLocalName(pkgXml, "language")[0]?.textContent?.trim() ?? "";
    const edition =
      elementsByLocalName(pkgXml, "publisher")[0]?.textContent?.trim() ?? "";

    const manifestItems = new Map<
      string,
      { href: string; mediaType: string; properties: string }
    >();
    let navPath: string | undefined;
    let ncxPath: string | undefined;
    let coverId: string | undefined;
    let coverPath: string | undefined;

    for (const meta of elementsByLocalName(pkgXml, "meta")) {
      if (meta.getAttribute("name") === "cover" && meta.getAttribute("content")) {
        coverId = meta.getAttribute("content")!;
      }
    }
    for (const item of elementsByLocalName(pkgXml, "item")) {
      const id = item.getAttribute("id");
      const href = item.getAttribute("href") ?? "";
      const mediaType = item.getAttribute("media-type") ?? "";
      const properties = item.getAttribute("properties") ?? "";
      if (!id || !href) continue;
      manifestItems.set(id, { href, mediaType, properties });
      if (/\bnav\b/.test(properties)) {
        try {
          navPath = resolveArchivePath(packagePath, href);
        } catch {
          /* ignore */
        }
      }
      if (mediaType === "application/x-dtbncx+xml") {
        try {
          ncxPath = resolveArchivePath(packagePath, href);
        } catch {
          /* ignore */
        }
      }
      if (/\bcover-image\b/.test(properties)) {
        try {
          coverPath = resolveArchivePath(packagePath, href);
        } catch {
          /* ignore */
        }
      }
    }
    if (!coverPath && coverId && manifestItems.has(coverId)) {
      try {
        coverPath = resolveArchivePath(packagePath, manifestItems.get(coverId)!.href);
      } catch {
        /* ignore */
      }
    }

    let coverDataUrl: string | undefined;
    if (coverPath) {
      const entry = archive.entries.get(coverPath);
      const mime = imageMimeForPath(coverPath);
      if (entry && mime && entry.uncompressedSize <= MAX_COVER_BYTES) {
        const coverBuf = await archive.read(coverPath);
        coverDataUrl = `data:${mime};base64,${coverBuf.toString("base64")}`;
      }
    }

    const encryptedPaths = new Set<string>();
    if (archive.entries.has("META-INF/encryption.xml")) {
      try {
        const encXml = parseXmlStrict(await archive.read("META-INF/encryption.xml"));
        for (const cipherRef of elementsByLocalName(encXml, "CipherReference")) {
          const uri = cipherRef.getAttribute("URI");
          if (uri) encryptedPaths.add(posix.normalize(uri));
        }
      } catch {
        /* ignore malformed encryption metadata */
      }
    }

    const spineEl = elementsByLocalName(pkgXml, "spine")[0];
    if (!ncxPath && spineEl?.getAttribute("toc")) {
      const tocItem = manifestItems.get(spineEl.getAttribute("toc")!);
      if (tocItem) {
        try {
          ncxPath = resolveArchivePath(packagePath, tocItem.href);
        } catch {
          /* ignore */
        }
      }
    }

    const itemrefs = elementsByLocalName(pkgXml, "itemref");
    const spineEntries: Array<{ idref: string; path: string; sectionId: string }> = [];
    const sectionPaths = new Map<string, string>();
    for (const ref of itemrefs) {
      const idref = ref.getAttribute("idref");
      if (!idref) continue;
      const item = manifestItems.get(idref);
      if (!item || !/xhtml|html|xml/i.test(item.mediaType)) continue;
      const resolved = resolveArchivePath(packagePath, item.href);
      const sectionId = `sec-${spineEntries.length + 1}`;
      spineEntries.push({ idref, path: resolved, sectionId });
      if (!sectionPaths.has(resolved)) {
        sectionPaths.set(resolved, sectionId);
      }
    }
    if (spineEntries.length === 0) {
      throw new Error("EPUB 没有可读的正文章节。");
    }

    // Parse nested TOC: prefer EPUB 3 nav.xhtml, fall back to EPUB 2 toc.ncx.
    const toc: ParsedTocNode[] = [];
    if (navPath && archive.entries.has(navPath)) {
      try {
        const navBytes = await archive.read(navPath);
        const navDoc = parse(decodeTextBytes(navBytes));
        const findTocNav = (node: HtmlNode): HtmlElement | undefined => {
          if (node.nodeName === "nav") {
            const type = getAttr(node, "epub:type") ?? "";
            const role = getAttr(node, "role") ?? "";
            if (/\btoc\b/i.test(type) || role === "doc-toc") {
              return node as HtmlElement;
            }
          }
          if ("childNodes" in node) {
            for (const c of node.childNodes) {
              const found = findTocNav(c);
              if (found) return found;
            }
          }
          return undefined;
        };
        const tocNav = findTocNav(navDoc);
        const rootOl = tocNav?.childNodes.find((c) => c.nodeName === "ol");
        if (rootOl) {
          extractNavTocRecursive(rootOl, navPath, sectionPaths, 1, toc);
        }
      } catch {
        /* fallback to ncx */
      }
    }
    if (toc.length === 0 && ncxPath && archive.entries.has(ncxPath)) {
      try {
        const ncxXml = parseXmlStrict(await archive.read(ncxPath));
        const navMap = elementsByLocalName(ncxXml, "navMap")[0];
        if (navMap) {
          extractNcxTocRecursive(navMap, ncxPath, sectionPaths, 1, toc);
        }
      } catch {
        /* ignore invalid ncx */
      }
    }

    const tocLabels = new Map<string, { title: string; level: number }>();
    for (const node of toc) {
      if (!tocLabels.has(node.sectionId)) {
        tocLabels.set(node.sectionId, { title: node.title, level: node.level });
      }
    }

    const sections: ParsedBookSection[] = [];
    let totalChars = 0;

    for (let i = 0; i < spineEntries.length; i++) {
      const entry = spineEntries[i]!;
      if (encryptedPaths.has(entry.path)) {
        throw new Error("这本 EPUB 正文已加密（DRM），暂不支持读取。");
      }
      const rawBytes = await archive.read(entry.path);
      let rawBodyHtml = "";
      let headingTitle: string | undefined;

      try {
        const doc = parseXmlStrict(rawBytes);
        for (const a of elementsByLocalName(doc, "a")) {
          const href = a.getAttribute("href") ?? "";
          if (!href || href.startsWith("#")) continue;
          if (/^[a-z]+:|^\//i.test(href)) {
            a.removeAttribute("href");
            continue;
          }
          try {
            const targetPath = resolveArchivePath(entry.path, href);
            const targetSectionId = sectionPaths.get(targetPath);
            const frag = href.includes("#") ? href.split("#")[1] ?? "" : "";
            if (targetSectionId) {
              a.setAttribute(
                "href",
                `#reader:${targetSectionId}:${encodeURIComponent(frag)}`,
              );
            } else {
              a.removeAttribute("href");
            }
          } catch {
            a.removeAttribute("href");
          }
        }
        for (const img of elementsByLocalName(doc, "img")) {
          const src = img.getAttribute("src") ?? "";
          img.removeAttribute("src");
          if (!src || /^[a-z]+:|^\//i.test(src)) continue;
          try {
            const imgPath = resolveArchivePath(entry.path, src);
            const mime = imageMimeForPath(imgPath);
            const zipEntry = archive.entries.get(imgPath);
            if (mime && zipEntry && zipEntry.uncompressedSize <= MAX_INLINE_IMAGE_BYTES) {
              const imgBuf = await archive.read(imgPath);
              img.setAttribute(
                "src",
                `data:${mime};base64,${imgBuf.toString("base64")}`,
              );
            }
          } catch {
            /* skip missing image */
          }
        }
        const body = elementsByLocalName(doc, "body")[0];
        if (!body) throw new Error("missing body");
        const headingEl =
          elementsByLocalName(doc, "h1")[0] ?? elementsByLocalName(doc, "h2")[0];
        headingTitle = headingEl?.textContent?.replace(/\s+/g, " ").trim();
        rawBodyHtml = body.toString();
      } catch {
        // Fallback cleanly to forgiving HTML5 parser when XHTML is malformed.
        const fallback = parseHtml5Fallback(rawBytes);
        rawBodyHtml = fallback.bodyHtml;
        headingTitle = fallback.heading;
      }

      const tocInfo = tocLabels.get(entry.sectionId);
      const sec = sanitizeSectionHtml(
        entry.sectionId,
        tocInfo?.title || headingTitle || `第 ${i + 1} 节`,
        rawBodyHtml,
        { level: tocInfo?.level ?? 1 },
      );
      sections.push(sec);
      totalChars += sec.charCount;
    }

    if (toc.length === 0) {
      for (const sec of sections) {
        toc.push({ title: sec.title, level: sec.level, sectionId: sec.sectionId });
      }
    }

    return {
      title,
      author,
      language,
      edition,
      format: "epub",
      ...(coverDataUrl ? { coverDataUrl } : {}),
      pageCount: sections.length,
      hasTextLayer: totalChars > 0,
      totalChars,
      toc,
      sections,
    };
  } finally {
    archive.close();
  }
}

async function resolvePdfOutline(
  pdf: {
    getOutline(): Promise<Array<{ title: string; dest: unknown; items?: unknown[] }> | null>;
    getDestination(dest: string): Promise<unknown[] | null>;
    getPageIndex(ref: unknown): Promise<number>;
  },
  nodes: Array<{ title: string; dest: unknown; items?: unknown[] }>,
  level: number,
  out: ParsedTocNode[],
  totalPages: number,
): Promise<void> {
  for (const node of nodes) {
    let pageNumber: number | undefined;
    try {
      const destArray =
        typeof node.dest === "string"
          ? await pdf.getDestination(node.dest)
          : Array.isArray(node.dest)
            ? node.dest
            : null;
      if (destArray && destArray[0]) {
        const idx = await pdf.getPageIndex(destArray[0]);
        if (Number.isInteger(idx) && idx >= 0 && idx < totalPages) {
          pageNumber = idx + 1;
        }
      }
    } catch {
      /* ignore unresolvable outline destination */
    }
    if (pageNumber !== undefined && node.title?.trim()) {
      out.push({
        title: node.title.replace(/\s+/g, " ").trim().slice(0, 200),
        level: Math.min(4, level),
        sectionId: `page-${pageNumber}`,
        pageNumber,
      });
    }
    if (Array.isArray(node.items) && node.items.length > 0 && level < 4) {
      await resolvePdfOutline(
        pdf,
        node.items as Array<{ title: string; dest: unknown; items?: unknown[] }>,
        level + 1,
        out,
        totalPages,
      );
    }
  }
}

async function parsePdfBook(titleFallback: string, bytes: Buffer): Promise<ParsedBook> {
  if (bytes.subarray(0, 5).toString("ascii") !== "%PDF-") {
    throw new Error("文件内容不是有效的 PDF。");
  }
  const pdfjsUrl = import.meta.resolve("pdfjs-dist/legacy/build/pdf.mjs");
  const assetRoot = resolve(dirname(fileURLToPath(pdfjsUrl)), "../..");
  const pdfjs = (await import(pdfjsUrl)) as {
    getDocument(opts: Record<string, unknown>): {
      promise: Promise<{
        numPages: number;
        getMetadata(): Promise<{ info?: Record<string, unknown> }>;
        getOutline(): Promise<Array<{ title: string; dest: unknown; items?: unknown[] }> | null>;
        getDestination(dest: string): Promise<unknown[] | null>;
        getPageIndex(ref: unknown): Promise<number>;
        getPage(n: number): Promise<{
          getTextContent(): Promise<{
            items: Array<{ str?: string; hasEOL?: boolean }>;
          }>;
          cleanup(): void;
        }>;
      }>;
      destroy(): Promise<void>;
    };
  };

  const task = pdfjs.getDocument({
    data: new Uint8Array(bytes),
    useSystemFonts: false,
    stopAtErrors: false,
    disableFontFace: true,
    cMapUrl: `${assetRoot}/cmaps/`,
    cMapPacked: true,
    standardFontDataUrl: `${assetRoot}/standard_fonts/`,
    wasmUrl: `${assetRoot}/wasm/`,
    verbosity: 0,
  });

  try {
    const pdf = await task.promise;
    const metaInfo = (await pdf.getMetadata().catch(() => ({ info: undefined }))).info ?? {};
    const title =
      typeof metaInfo.Title === "string" && metaInfo.Title.trim()
        ? metaInfo.Title.trim().slice(0, 200)
        : titleFallback || "未命名 PDF";
    const author =
      typeof metaInfo.Author === "string" ? metaInfo.Author.trim().slice(0, 500) : "";

    const toc: ParsedTocNode[] = [];
    const outline = await pdf.getOutline().catch(() => null);
    if (outline && outline.length > 0) {
      await resolvePdfOutline(pdf, outline, 1, toc, pdf.numPages);
    }

    const sections: ParsedBookSection[] = [];
    let totalChars = 0;
    for (let n = 1; n <= pdf.numPages; n++) {
      const page = await pdf.getPage(n);
      const data = await page.getTextContent();
      const text = data.items
        .filter((x) => typeof x.str === "string")
        .map((x) => `${x.str ?? ""}${x.hasEOL ? "\n" : ""}`)
        .join("");
      page.cleanup();
      const trimmed = text.trim();
      const html = trimmed
        ? trimmed
            .split(/\n{2,}/)
            .map((p) => `<p>${escapeHtml(p).replace(/\n/g, "<br/>")}</p>`)
            .join("\n")
        : "";
      const sec = sanitizeSectionHtml(`page-${n}`, `第 ${n} 页`, html, {
        level: 1,
        pageNumber: n,
      });
      sections.push(sec);
      totalChars += sec.charCount;
    }

    if (toc.length === 0) {
      for (const sec of sections) {
        toc.push({
          title: sec.title,
          level: 1,
          sectionId: sec.sectionId,
          pageNumber: sec.pageNumber,
        });
      }
    }

    return {
      title,
      author,
      language: "",
      edition: "",
      format: "pdf",
      pageCount: pdf.numPages,
      hasTextLayer: totalChars > 0,
      totalChars,
      toc,
      sections,
    };
  } finally {
    await task.destroy();
  }
}

export async function parseBookBytes(
  fileName: string,
  bytes: Buffer,
): Promise<ParsedBook> {
  if (!bytes.length) {
    throw new Error("书籍文件内容为空。");
  }
  const baseName = fileName.split(/[\\/]/).pop() ?? fileName;
  const dot = baseName.lastIndexOf(".");
  const ext = dot >= 0 ? baseName.slice(dot + 1).toLowerCase() : "";
  const titleFallback = (dot >= 0 ? baseName.slice(0, dot) : baseName).trim() || "未命名书籍";

  if (ext === "epub") {
    return parseEpubBook(titleFallback, bytes);
  }
  if (ext === "pdf") {
    return parsePdfBook(titleFallback, bytes);
  }
  if (ext === "docx") {
    const archive = await openZipArchive(bytes);
    try {
      for (const path of archive.entries.keys()) {
        if (/\.xml$/i.test(path)) {
          parseXmlStrict(await archive.read(path));
        }
      }
    } finally {
      archive.close();
    }
    const result = await mammoth.convertToHtml(
      { buffer: bytes },
      { externalFileAccess: false, includeEmbeddedStyleMap: false },
    );
    const split = splitHtmlIntoSections(result.value, titleFallback);
    return {
      title: titleFallback,
      author: "",
      language: "",
      edition: "",
      format: "docx",
      pageCount: split.sections.length,
      hasTextLayer: split.totalChars > 0,
      totalChars: split.totalChars,
      toc: split.toc,
      sections: split.sections,
    };
  }
  if (ext === "md" || ext === "markdown") {
    const tree = unified().use(remarkParse).use(remarkGfm).parse(decodeTextBytes(bytes));
    const rendered = toHtml(toHast(tree)!);
    const split = splitHtmlIntoSections(rendered, titleFallback);
    return {
      title: titleFallback,
      author: "",
      language: "",
      edition: "",
      format: "markdown",
      pageCount: split.sections.length,
      hasTextLayer: split.totalChars > 0,
      totalChars: split.totalChars,
      toc: split.toc,
      sections: split.sections,
    };
  }
  if (ext === "html" || ext === "htm") {
    const fallback = parseHtml5Fallback(bytes);
    const split = splitHtmlIntoSections(fallback.bodyHtml, titleFallback);
    return {
      title: fallback.heading || titleFallback,
      author: "",
      language: "",
      edition: "",
      format: "html",
      pageCount: split.sections.length,
      hasTextLayer: split.totalChars > 0,
      totalChars: split.totalChars,
      toc: split.toc,
      sections: split.sections,
    };
  }
  if (ext === "txt" || ext === "") {
    return parseTxtBook(titleFallback, bytes);
  }
  throw new Error(`暂不支持的书籍格式：.${ext}。支持 EPUB、PDF、TXT、Markdown、HTML、DOCX。`);
}
