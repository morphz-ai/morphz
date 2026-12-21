import { parseResourceAddress } from "../../../packages/core/src/resource-address.js";
import type { Link, Parent, Root, Text } from "mdast";
import type { Plugin } from "unified";
import { SKIP, visit } from "unist-util-visit";
import { location } from "vfile-location";
import { t } from "./i18n/index.js";

export type ContentLink = { id: string; revision?: number };
export type TargetFileLink = { targetId: string; path: string };
const contentId = /^content_[a-f0-9]{40}$/;
const targetIdPattern = /^[A-Za-z0-9._-]{1,200}$/;

/** Electron adds a transport envelope to rejected IPC; retain the actual cause. */
export function resourceLinkError(cause: unknown): string {
  return cause instanceof Error
    ? cause.message.replace(
        /^Error invoking remote method '(?:open-local-file|application:open-session-file|open-external)': (?:Error: )?/,
        "",
      )
    : t("common_b.resourceLink.openFailed");
}

/** Navigation references only, never delivery receipts or access grants. */
export function contentLink(value: string): ContentLink | null {
  const legacy =
    /^(?:morphz:\/\/artifact\/|artifact:|\/artifacts\/)([a-zA-Z0-9_-]{1,100})$/.exec(
      value,
    );
  if (legacy) return { id: legacy[1]! };
  const ref = parseResourceAddress(value);
  if (ref?.kind !== "content") return null;
  return { id: ref.id, ...(ref.revision !== undefined ? { revision: ref.revision } : {}) };
}

/** Execution-target-qualified file references (`morphz://file/<target_id>?path=...`). */
export function targetFileLink(value: string): TargetFileLink | null {
  try {
    const url = new URL(value);
    if (
      url.protocol !== "morphz:" ||
      url.host !== "file" ||
      url.username ||
      url.password ||
      url.hash ||
      !/^\/[A-Za-z0-9._-]{1,200}$/.test(url.pathname)
    ) {
      return null;
    }
    const targetId = url.pathname.slice(1);
    if (!targetIdPattern.test(targetId)) return null;
    const entries = [...url.searchParams];
    if (entries.length !== 1 || entries[0]![0] !== "path") {
      return null;
    }
    const rawPath = entries[0]![1].trim();
    if (
      !rawPath ||
      rawPath.length > 4096 ||
      /[\u0000-\u001f\u007f]/.test(rawPath) ||
      rawPath.startsWith("//") ||
      rawPath.endsWith("/") ||
      rawPath.endsWith("\\")
    ) {
      return null;
    }
    const isAbs =
      /^\/(?!\/)/.test(rawPath) || /^[A-Za-z]:[\\/]/.test(rawPath);
    if (!isAbs) {
      if (
        rawPath.includes("\\") ||
        /^[A-Za-z][A-Za-z\d+.-]*:/.test(rawPath)
      ) {
        return null;
      }
      const parts = rawPath.replace(/^\.\//, "").split("/");
      if (parts.some((part) => !part || part === "." || part === "..")) {
        return null;
      }
    }
    return { targetId, path: rawPath };
  } catch {
    return null;
  }
}

/** Runtime-owned session attachment references (`morphz://attachment/<event_id>/<attachment_id>`). */
export function attachmentLink(value: string): string | null {
  const trimmed = value.trim();
  const match =
    /^morphz:\/\/attachment\/([A-Za-z0-9._-]{1,255})\/([A-Za-z0-9._-]{1,255})$/.exec(
      trimmed,
    );
  if (!match) return null;
  const [, eventId, attachmentId] = match;
  if (
    eventId === "." ||
    eventId === ".." ||
    attachmentId === "." ||
    attachmentId === ".."
  ) {
    return null;
  }
  return trimmed;
}

/** A local absolute address, not an application-relative URL or remote share.
 * Main independently validates the real filesystem target at the click. */
export function localFileLink(value: string): string | null {
  if (!value || value.length > 8192 || /[\u0000-\u001f\u007f]/.test(value))
    return null;
  if (value.startsWith("~/")) {
    if (
      value.startsWith("~//") ||
      /[?#\\]/.test(value) ||
      /%2f|%5c/i.test(value)
    )
      return null;
    try {
      const decoded = decodeURIComponent(value.slice(2));
      if (/[\u0000-\u001f\u007f\\]/.test(decoded)) return null;
      const stripped = decoded.endsWith("/") ? decoded.slice(0, -1) : decoded;
      if (!stripped) return null;
      const parts = stripped.split("/");
      if (parts.some((part) => !part || part === "." || part === ".."))
        return null;
      return `~/${decoded}`;
    } catch {
      return null;
    }
  }
  if (
    !value.startsWith("file:") &&
    !/^\/(?!\/)/.test(value) &&
    !/^[A-Za-z]:[\\/]/.test(value)
  )
    return null;
  if (/^\/(?:api|artifacts)(?:\/|$)/.test(value)) return null;
  try {
    const url = new URL(
      value.startsWith("file:")
        ? value
        : /^[A-Za-z]:/.test(value)
          ? `file:///${value.replaceAll("\\", "/")}`
          : `file://${value}`,
    );
    if (
      url.protocol !== "file:" ||
      url.hostname ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      /%2f|%5c/i.test(url.pathname)
    )
      return null;
    const path = decodeURIComponent(url.pathname);
    if (
      /[\u0000-\u001f\u007f\\]/.test(path) ||
      path.startsWith("//") ||
      /^\/(?:api|artifacts)(?:\/|$)/.test(path)
    )
      return null;
    return /^\/[A-Za-z]:\//.test(path) ? path.slice(1) : path;
  } catch {
    return null;
  }
}

/** Explicit relative file destinations remain links. Resolution needs a live,
 * authorized execution workspace at the Human click, never the UI URL/cwd. */
export function relativeFileLink(value: string): string | null {
  if (
    !value ||
    value.length > 4096 ||
    /^[\/\\]|^~\/|^[A-Za-z][A-Za-z\d+.-]*:/.test(value) ||
    /[?#\\\u0000-\u001f\u007f]/.test(value) ||
    /%2f|%5c/i.test(value)
  )
    return null;
  try {
    const decoded = decodeURIComponent(value);
    const parts = decoded.replace(/^\.\//, "").split("/");
    if (
      /[\u0000-\u001f\u007f\\]/.test(decoded) ||
      parts.some((part) => !part || part === "." || part === "..") ||
      !/\.[A-Za-z0-9]{1,12}$/.test(parts.at(-1)!)
    )
      return null;
    return value;
  } catch {
    return null;
  }
}

export function resolveWorkspaceFileLink(
  value: string,
  root: string,
): string | null {
  const relative = relativeFileLink(value);
  const base = literalResourceLink(root.replace(/\/+$/, "") + "/");
  if (!relative || !base) return null;
  try {
    const resolved = localFileLink(new URL(relative, base).href);
    const basePath = localFileLink(base);
    return resolved && basePath && resolved.startsWith(basePath)
      ? resolved
      : null;
  } catch {
    return null;
  }
}

/** Inline code is literal, so encode once before passing through URL policy. */
export function literalResourceLink(value: string): string | null {
  if (contentId.test(value)) return `morphz://content/${value}`;
  if (parseResourceAddress(value) || contentLink(value)) return value;
  if (targetFileLink(value)) return value;
  const attachment = attachmentLink(value);
  if (attachment) return attachment;
  if (value.startsWith("~/")) {
    const href =
      "~/" +
      value
        .slice(2)
        .split("/")
        .map(encodeURIComponent)
        .join("/");
    return localFileLink(href) ? href : null;
  }
  if (/^\/(?!\/)/.test(value) || /^[A-Za-z]:[\\/]/.test(value)) {
    const href =
      (/^[A-Za-z]:/.test(value) ? "file:///" : "file://") +
      value
        .replaceAll("\\", "/")
        .split("/")
        .map(encodeURIComponent)
        .join("/")
        .replace(/^([A-Za-z])%3A/, "$1:");
    return localFileLink(href) ? href : null;
  }
  return value.startsWith("file:") && localFileLink(value) ? value : null;
}

const textResourcePattern =
  /https?:\/\/[^\s<>()[\]{}"'`，。；：！？、（）【】《》「」『』“”‘’]+|(?<![A-Za-z0-9_\/-])content_[a-f0-9]{40}(?![A-Za-z0-9_-])|(?<![A-Za-z0-9_.:\/@<\\-])morphz:\/\/(?:content|task|project|conversation)\/[^\s<>()[\]{}"'`，。；：！？、（）【】《》「」『』“”‘’]+|(?<![A-Za-z0-9_.:\/@<\\-])morphz:\/\/file\/[A-Za-z0-9._-]{1,200}\?path=[^\s<>()[\]{}"'`，。；：！？、（）【】《》「」『』“”‘’]+|(?<![A-Za-z0-9_.:\/@<\\-])morphz:\/\/attachment\/[A-Za-z0-9._-]{1,255}\/[A-Za-z0-9._-]{1,255}|(?<![A-Za-z0-9_.:\/@<\\-~])~\/(?:[^\s<>()[\]{}"'`，。；：！？、（）【】《》「」『』“”‘’\/]+\/)*[^\s<>()[\]{}"'`，。；：！？、（）【】《》「」『』“”‘’\/.][^\s<>()[\]{}"'`，。；：！？、（）【】《》「」『』“”‘’\/]*\/?(?![A-Za-z0-9_\/-])|(?<![A-Za-z0-9_.:\/@<\\-])\/(?!\/)(?:[^\s<>()[\]{}"'`，。；：！？、（）【】《》「」『』“”‘’\/]+\/)+[^\s<>()[\]{}"'`，。；：！？、（）【】《》「」『』“”‘’\/.][^\s<>()[\]{}"'`，。；：！？、（）【】《》「」『』“”‘’\/]*\.[A-Za-z0-9]{1,12}(?![A-Za-z0-9_\/-])|(?<![A-Za-z0-9_.:\/@<\\-])\/(?!\/)(?:[^\s<>()[\]{}"'`，。；：！？、（）【】《》「」『』“”‘’\/]+\/){2,}(?![A-Za-z0-9_\/-])|(?<![A-Za-z0-9_.:\/@<\\-])[A-Za-z]:(?:[\\\/][^\s<>()[\]{}"'`，。；：！？、（）【】《》「」『』“”‘’\\\/]+)+\.[A-Za-z0-9]{1,12}(?![A-Za-z0-9_\\\/-])|(?<![A-Za-z0-9_.:\/@<\\-])[A-Za-z]:(?:[\\\/][^\s<>()[\]{}"'`，。；：！？、（）【】《》「」『』“”‘’\\\/]+)+[\\\/](?![A-Za-z0-9_\\\/-])/g;

/** Use the mature Markdown AST. Only semantic IDs and safe plain-text file
 * paths in prose are decorated; URLs, ratios, fences and arbitrary code remain copyable. */
export const contentReferenceLinks: Plugin<[], Root> = function () {
  return (tree, file) => {
    const source = String(file);
    let positions: ReturnType<typeof location> | undefined;
    visit(tree, (node, index, parent) => {
      if (node.type === "link" || node.type === "linkReference") return SKIP;
      if (node.type === "inlineCode" && index !== undefined && parent) {
        const href = literalResourceLink(node.value);
        if (href) {
          (parent as Parent).children.splice(index, 1, {
            type: "link",
            url: href,
            children: [node],
            position: node.position,
          });
          return index + 1;
        }
        return;
      }
      if (node.type !== "text" || index === undefined || !parent) return;
      const matches = [...node.value.matchAll(textResourcePattern)];
      if (!matches.length) return;
      const start = node.position?.start.offset;
      const exact =
        start !== undefined &&
        source.slice(start, node.position?.end.offset) === node.value;
      const text = (from: number, to: number): Text => ({
        type: "text",
        value: node.value.slice(from, to),
        ...(exact
          ? {
              position: {
                start: (positions ??= location(file)).toPoint(start + from)!,
                end: positions.toPoint(start + to)!,
              },
            }
          : {}),
      });
      const replacement: (Text | Link)[] = [];
      let cursor = 0;
      for (const match of matches) {
        let raw = match[0];
        if (raw.startsWith("http://") || raw.startsWith("https://")) {
          continue;
        }
        let href: string | null = null;
        if (contentId.test(raw)) {
          href = `morphz://content/${raw}`;
        } else if (raw.startsWith("morphz://")) {
          raw = raw.replace(/[.:!?~]+$/u, "");
          href = parseResourceAddress(raw) || targetFileLink(raw) || attachmentLink(raw) ? raw : null;
        } else {
          if (raw.startsWith("~/") && !raw.endsWith("/")) {
            raw = raw.replace(/[.,:!?]+$/u, "");
          }
          href = literalResourceLink(raw);
        }
        if (!href) continue;
        if (match.index > cursor) replacement.push(text(cursor, match.index));
        const label = text(match.index, match.index + raw.length);
        replacement.push({
          type: "link",
          url: href,
          children: [label],
          ...(label.position ? { position: label.position } : {}),
        });
        cursor = match.index + raw.length;
      }
      if (!replacement.length) return;
      if (cursor < node.value.length)
        replacement.push(text(cursor, node.value.length));
      (parent as Parent).children.splice(index, 1, ...replacement);
      return index + replacement.length;
    });
  };
};

export function sessionPermissionsReadScope(scope: {
  projectId: string;
  conversationId: string;
}): { projectId: string; conversationId: string } {
  return {
    projectId: scope.projectId,
    conversationId: scope.conversationId,
  };
}
