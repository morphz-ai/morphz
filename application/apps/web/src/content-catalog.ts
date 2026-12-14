import type { Artifact, Workspace } from "../../../packages/core/src/model.js";
import type { Publication } from "../../../packages/core/src/reader.js";
import { documentExcerpt } from "./document-presentation.js";

export const publicationLabels: Record<Publication["format"], string> = {
  epub: "EPUB",
  pdf: "PDF",
  docx: "DOCX",
  doc: "DOC",
  rtf: "RTF",
  html: "HTML",
  markdown: "Markdown",
  text: "TXT",
};

export const contentSorts = {
  updated: "最近修改",
  created: "最近创建",
  title: "名称",
} as const;
export const archivedContentSorts = {
  archived: "归档时间",
  size: "占用空间",
  updated: "最近修改",
  title: "名称",
} as const;
export type ContentSort =
  | keyof typeof contentSorts
  | keyof typeof archivedContentSorts;

export function formatContentBytes(bytes?: number | null): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  if (bytes < 10 * 1024 * 1024)
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.round(bytes / (1024 * 1024))} MB`;
}

export function formatLibraryTime(iso: string, now = new Date()): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const sameYear = date.getFullYear() === now.getFullYear();
  const sameDay =
    sameYear &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  if (sameDay) {
    return date.toLocaleTimeString("zh-CN", {
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
  }
  if (sameYear) {
    return date.toLocaleDateString("zh-CN", {
      month: "short",
      day: "numeric",
    });
  }
  return `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()}`;
}
export function compareContent(
  sort: ContentSort,
  a: Pick<Artifact, "id" | "title" | "createdAt" | "updatedAt">,
  b: Pick<Artifact, "id" | "title" | "createdAt" | "updatedAt">,
) {
  return (
    (sort === "title"
      ? a.title.localeCompare(b.title, "zh-CN")
      : sort === "created"
        ? b.createdAt.localeCompare(a.createdAt)
        : b.updatedAt.localeCompare(a.updatedAt)) || a.id.localeCompare(b.id)
  );
}
export function contentOrigin(
  a: Pick<Artifact, "createdBy"> &
    Partial<Pick<Artifact, "source">> & {
      content?: Pick<Artifact["content"], "kind">;
    },
  actors: Workspace["actants"],
) {
  if (a.source || a.content?.kind === "publication") return "导入副本";
  // Agent work records the initiating Human principal and the Agent actant.
  // Human attribution still requires both IDs to match.
  const author = actors.find(
    (actor) =>
      actor.id === a.createdBy.actantId &&
      (actor.kind === "agent" || actor.principalId === a.createdBy.principalId),
  );
  return author
    ? `${author.name}${author.kind === "agent" ? "生成" : "创建"}`
    : "作者未知";
}
export function relatedContentTasks(
  a: Artifact,
  objects: Artifact[],
  relations: Workspace["relations"],
) {
  return objects.filter(
    (task) =>
      task.content.kind === "task" &&
      (task.content.resultIds.includes(a.id) ||
        relations.some(
          (r) =>
            r.type === "produces" && r.fromId === task.id && r.toId === a.id,
        )),
  );
}
/** A bounded excerpt of actual text, not an invented AI summary. */
export function catalogExcerpt(a: Artifact) {
  if (a.content.kind === "document") {
    const markdown = a.content.markdown
      .slice(0, 1600)
      .replace(/^(?:#{1,6}\s*)?(?:使用说明|说明|目录)\s*$/gmu, "");
    return documentExcerpt(markdown, a.title);
  }
  if (a.content.kind === "website") return a.content.description;
  if (a.content.kind === "image") return a.content.alt;
  return "";
}
