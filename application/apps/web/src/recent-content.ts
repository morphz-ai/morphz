import type { CatalogContentEntry } from "./catalog-content-entries.js";
import type {
  LocalEntryKind,
  LocalFileKind,
} from "../../../packages/core/src/local-documents.js";
import { intlLocale } from "./i18n/format.js";

export type ArtifactContentVisit = {
  kind?: "artifact";
  artifactId: string;
  openedAt: number;
};

export type LocalFileContentVisit = {
  kind: "local-file";
  localDocId: string;
  projectId?: string;
  path: string;
  title: string;
  fileKind: LocalFileKind;
  entryKind: LocalEntryKind;
  openedAt: number;
};

export type ContentVisit = ArtifactContentVisit | LocalFileContentVisit;

export type UnifiedRecentItem =
  | {
      kind: "artifact";
      id: string;
      entry: CatalogContentEntry;
      openedAt: number;
    }
  | {
      kind: "local-file";
      id: string;
      localDocId: string;
      path: string;
      title: string;
      fileKind: LocalFileKind;
      entryKind: LocalEntryKind;
      openedAt: number;
    };

const historyLimit = 100;

function visitKey(entry: ContentVisit): string {
  return entry.kind === "local-file"
    ? `local:${entry.localDocId}`
    : `artifact:${entry.artifactId}`;
}

/** Personal navigation history, not creation order or Agent read activity. */
export function contentVisits(value: unknown): ContentVisit[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const result: ContentVisit[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object") continue;
    const raw = entry as Record<string, unknown>;
    const openedAt = raw.openedAt;
    if (
      typeof openedAt !== "number" ||
      !Number.isFinite(openedAt) ||
      openedAt <= 0 ||
      !Number.isFinite(new Date(openedAt).getTime())
    ) {
      continue;
    }
    if (raw.kind === "local-file") {
      if (
        typeof raw.localDocId !== "string" ||
        !raw.localDocId ||
        typeof raw.path !== "string" ||
        !raw.path ||
        typeof raw.title !== "string" ||
        !raw.title
      ) {
        continue;
      }
      const item: LocalFileContentVisit = {
        kind: "local-file",
        localDocId: raw.localDocId,
        ...(typeof raw.projectId === "string" && raw.projectId
          ? { projectId: raw.projectId }
          : {}),
        path: raw.path,
        title: raw.title,
        fileKind:
          typeof raw.fileKind === "string"
            ? (raw.fileKind as LocalFileKind)
            : "text",
        entryKind: raw.entryKind === "directory" ? "directory" : "file",
        openedAt,
      };
      const key = visitKey(item);
      if (seen.has(key)) continue;
      seen.add(key);
      result.push(item);
    } else {
      if (typeof raw.artifactId !== "string" || !raw.artifactId) continue;
      const item: ArtifactContentVisit = {
        artifactId: raw.artifactId,
        openedAt,
      };
      const key = visitKey(item);
      if (seen.has(key)) continue;
      seen.add(key);
      result.push(item);
    }
    if (result.length >= historyLimit) break;
  }
  return result;
}

export function visitContent(
  history: ContentVisit[],
  artifactId: string,
  openedAt = Date.now(),
): ContentVisit[] {
  // Event order stays correct even when the device clock moves backwards.
  return contentVisits([{ artifactId, openedAt }, ...history]);
}

export function visitLocalDocument(
  history: ContentVisit[],
  doc: {
    localDocId: string;
    projectId?: string;
    path: string;
    title: string;
    fileKind: LocalFileKind;
    entryKind: LocalEntryKind;
  },
  openedAt = Date.now(),
): ContentVisit[] {
  return contentVisits([
    {
      kind: "local-file",
      localDocId: doc.localDocId,
      ...(doc.projectId ? { projectId: doc.projectId } : {}),
      path: doc.path,
      title: doc.title,
      fileKind: doc.fileKind,
      entryKind: doc.entryKind,
      openedAt,
    },
    ...history,
  ]);
}

export function recentContent(
  history: ContentVisit[],
  entries: CatalogContentEntry[],
  workspaceId: string | null,
  limit = 4,
) {
  const available = new Map(
    entries
      .filter((entry) => !workspaceId || entry.value.projectId === workspaceId)
      .map((entry) => [
        entry.kind === "script"
          ? (entry.value.contentId ?? entry.value.id)
          : entry.value.id,
        entry,
      ]),
  );
  return contentVisits(history)
    .flatMap((visit) => {
      if (visit.kind === "local-file") return [];
      const entry = available.get(visit.artifactId);
      return entry ? [{ entry, openedAt: visit.openedAt }] : [];
    })
    .slice(0, limit);
}

/** Unified recents mixing managed Library artifacts and local files/directories. */
export function recentUnifiedContent(
  history: ContentVisit[],
  entries: CatalogContentEntry[],
  workspaceId: string | null,
  limit = 6,
): UnifiedRecentItem[] {
  const available = new Map(
    entries
      .filter((entry) => !workspaceId || entry.value.projectId === workspaceId)
      .map((entry) => [
        entry.kind === "script"
          ? (entry.value.contentId ?? entry.value.id)
          : entry.value.id,
        entry,
      ]),
  );
  return contentVisits(history)
    .flatMap<UnifiedRecentItem>((visit) => {
      if (visit.kind === "local-file") {
        if (workspaceId && visit.projectId && visit.projectId !== workspaceId) {
          return [];
        }
        return [
          {
            kind: "local-file",
            id: `local:${visit.localDocId}`,
            localDocId: visit.localDocId,
            path: visit.path,
            title: visit.title,
            fileKind: visit.fileKind,
            entryKind: visit.entryKind,
            openedAt: visit.openedAt,
          },
        ];
      }
      const entry = available.get(visit.artifactId);
      return entry
        ? [
            {
              kind: "artifact",
              id: entry.value.id,
              entry,
              openedAt: visit.openedAt,
            },
          ]
        : [];
    })
    .slice(0, limit);
}

export function contentVisitTime(openedAt: number) {
  return new Intl.DateTimeFormat(intlLocale(), {
    year:
      new Date(openedAt).getFullYear() === new Date().getFullYear()
        ? undefined
        : "numeric",
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(openedAt);
}
