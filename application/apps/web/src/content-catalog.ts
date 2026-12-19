import type { Artifact, Workspace } from "../../../packages/core/src/model.js";
import type { Publication } from "../../../packages/core/src/reader.js";
import { documentExcerpt } from "./document-presentation.js";
import { t } from "./i18n/index.js";
import { compareLocaleStrings, intlLocale } from "./i18n/format.js";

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
  get updated() {
    return t("library.sort.updated");
  },
  get created() {
    return t("library.sort.created");
  },
  get title() {
    return t("library.sort.title");
  },
};
export const archivedContentSorts = {
  get archived() {
    return t("library.sort.archived");
  },
  get size() {
    return t("library.sort.size");
  },
  get updated() {
    return t("library.sort.updated");
  },
  get title() {
    return t("library.sort.title");
  },
};
export function getContentSorts(): Record<keyof typeof contentSorts, string> {
  return {
    updated: t("library.sort.updated"),
    created: t("library.sort.created"),
    title: t("library.sort.title"),
  };
}
export function getArchivedContentSorts(): Record<
  keyof typeof archivedContentSorts,
  string
> {
  return {
    archived: t("library.sort.archived"),
    size: t("library.sort.size"),
    updated: t("library.sort.updated"),
    title: t("library.sort.title"),
  };
}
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
    return date.toLocaleTimeString(intlLocale(), {
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
  }
  if (sameYear) {
    return date.toLocaleDateString(intlLocale(), {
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
      ? compareLocaleStrings(a.title, b.title)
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
  if (a.source || a.content?.kind === "publication")
    return t("library.common.importedCopy");
  // Agent work records the initiating Human principal and the Agent actant.
  // Human attribution still requires both IDs to match.
  const author = actors.find(
    (actor) =>
      actor.id === a.createdBy.actantId &&
      (actor.kind === "agent" || actor.principalId === a.createdBy.principalId),
  );
  return author
    ? t(
        author.kind === "agent"
          ? "library.catalog.generatedBy"
          : "library.catalog.createdBy",
        { name: author.name },
      )
    : t("library.catalog.unknownAuthor");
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
