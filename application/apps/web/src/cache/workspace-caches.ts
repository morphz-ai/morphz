import type { PDFDocumentProxy } from "pdfjs-dist";
import type {
  Bookmark,
} from "../../../../packages/core/src/bookmarks.js";
import type { DirectoryGrant } from "../../../../packages/core/src/local-files.js";
import type {
  ReadingLocation,
  ReadingMark,
  ReadingPreferences,
  ReadingSection,
} from "../../../../packages/core/src/reader.js";
import type { SearchHit } from "../../../../packages/core/src/retrieval.js";
import type { ScriptEditorProduction } from "../script-editor-reader.js";
import type { ContentSearchPage } from "../content-search-page.js";
import type { ArtifactVersionMetadata } from "../data/artifact-version-reads.js";
import type { ProfileSnapshot } from "../../../../packages/core/src/profile.js";
import type { SessionEvaluationSnapshot } from "../../../../packages/core/src/session-evaluation.js";
import type {
  ContentCursor,
  PlatformContent,
  PlatformContentGraph,
  PlatformProjectOverview,
  PlatformProjectUnderstanding,
  PlatformWorkRelation,
} from "../platform-client.js";

/**
 * Bounded LRU cache backed by Map insertion order.
 * Re-inserting on read promotes to most-recently-used.
 */
export class LruCache<V> {
  private readonly store = new Map<string, V>();

  constructor(
    private readonly maxEntries: number,
    private readonly onEvict?: (value: V, key: string) => void,
  ) {}

  get size(): number {
    return this.store.size;
  }

  get(key: string): V | undefined {
    const hit = this.store.get(key);
    if (hit === undefined) return undefined;
    this.store.delete(key);
    this.store.set(key, hit);
    return hit;
  }

  peek(key: string): V | undefined {
    return this.store.get(key);
  }

  set(key: string, value: V): void {
    const existing = this.store.get(key);
    if (existing !== undefined) {
      this.store.delete(key);
      if (existing !== value) this.onEvict?.(existing, key);
    }
    this.store.set(key, value);
    while (this.store.size > this.maxEntries) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.store.get(oldestKey);
      this.store.delete(oldestKey);
      if (oldest !== undefined) this.onEvict?.(oldest, oldestKey);
    }
  }

  delete(key: string): void {
    const existing = this.store.get(key);
    if (existing === undefined) return;
    this.store.delete(key);
    this.onEvict?.(existing, key);
  }

  deleteByPrefix(prefix: string): void {
    for (const [key, value] of [...this.store.entries()]) {
      if (!key.startsWith(prefix)) continue;
      this.store.delete(key);
      this.onEvict?.(value, key);
    }
  }

  clear(): void {
    if (!this.onEvict) {
      this.store.clear();
      return;
    }
    const entries = [...this.store.entries()];
    this.store.clear();
    for (const [key, value] of entries) {
      this.onEvict(value, key);
    }
  }
}

export type NotificationSnapshotItem = {
  id: string;
  artifactId: string;
  title: string;
  reason: string;
  read: boolean;
};

export type NotificationSnapshotCache = {
  mode: "all" | "off";
  revision: number;
  unread: number;
  items: NotificationSnapshotItem[];
};

export type CachedContentDirectoryPage = {
  items: PlatformContent[];
  count: number | null;
  nextCursor: ContentCursor | null;
  searchError: string;
  matches: SearchHit[];
  searchPage?: ContentSearchPage;
};

export type CachedReaderSectionEntry = {
  id: string;
  title: string;
  characters: number;
};

export type CachedReaderStateEntry = {
  position: {
    location: ReadingLocation;
    preferences: ReadingPreferences;
    revision: number;
  } | null;
};

type ReaderPdfLoad = {
  promise: Promise<PDFDocumentProxy>;
  dispose: () => Promise<void>;
};
type CachedPdfDocumentEntry = ReaderPdfLoad & { readers: number };

export type CachedBookmarkListEntry = {
  rows: Bookmark[];
  hasMore: boolean;
};

export type CachedArtifactVersionPage = {
  versions: ArtifactVersionMetadata[];
  nextCursor: number | null;
};

let activeScopeKey: string | null = null;

export function workspaceCacheScope(client: {
  boot: { centerId: string; principalId: string; csrfToken: string } | null;
  contentAccessGeneration: number;
}): string | null {
  if (!client.boot) return null;
  return `${client.boot.centerId}:${client.boot.principalId}:${client.boot.csrfToken}:${client.contentAccessGeneration}`;
}

export function activeWorkspaceCacheScope(): string | null {
  return activeScopeKey;
}

export const notificationsCacheState: {
  snapshot: NotificationSnapshotCache | null;
  inFlight: Promise<NotificationSnapshotCache> | null;
  lastFetchedAt: number;
  fromStartup?: boolean;
} = {
  snapshot: null,
  inFlight: null,
  lastFetchedAt: 0,
  fromStartup: false,
};

export const contentDirectoryCache = new LruCache<CachedContentDirectoryPage>(24);

export const readerBookCache = {
  state: new LruCache<CachedReaderStateEntry>(16),
  contents: new LruCache<CachedReaderSectionEntry[]>(16),
  sections: new LruCache<ReadingSection>(24),
  marksBySection: new LruCache<ReadingMark[]>(32),
  pdfDocs: new LruCache<CachedPdfDocumentEntry>(4, (entry) => {
    // Destroy the loading task itself: a pending PDF need not ever resolve.
    void entry.dispose().catch(() => {});
  }),
  pdfThumbnails: new LruCache<string>(24),
};

export function retainReaderPdfDocument(key: string, load: () => ReaderPdfLoad) {
  const cache = readerBookCache.pdfDocs;
  let entry = cache.get(key);
  if (!entry) {
    const created = { ...load(), readers: 0 };
    entry = created;
    cache.set(key, created);
    void created.promise.catch(() => {
      if (cache.peek(key) === created) cache.delete(key);
    });
  }
  const owned = entry;
  owned.readers++;
  let released = false;
  return {
    promise: owned.promise,
    release() {
      if (released) return;
      released = true;
      if (--owned.readers !== 0) return;
      // React can replace the original-page surface with its OCR comparison
      // in the same commit. Share that live document, never an idle worker.
      queueMicrotask(() => {
        if (owned.readers === 0 && cache.peek(key) === owned)
          cache.delete(key);
      });
    },
  };
}

export const bookmarksCache = {
  savedByUrl: new LruCache<Bookmark | null>(64),
  lists: new LruCache<CachedBookmarkListEntry>(16),
};

export const modelCatalogCache = new LruCache<unknown>(8);

export const artifactVersionsCache = new LruCache<CachedArtifactVersionPage>(24);

export const directoriesListCache = {
  lists: new LruCache<DirectoryGrant[]>(16),
  inFlight: new Map<string, Promise<DirectoryGrant[]>>(),
};

export const composerPopoverCache = new LruCache<unknown>(16);

export const scriptEditorCache = new LruCache<ScriptEditorProduction>(16);

export const profileStartupCache = new LruCache<ProfileSnapshot>(4);

export const sessionEvaluationStartupCache = new LruCache<SessionEvaluationSnapshot>(8);

export const projectOverviewCache = new LruCache<{
  revision: number;
  platformRevision: number;
  snapshot: PlatformProjectOverview;
}>(16);

export const projectUnderstandingCache = new LruCache<{
  platformRevision: number;
  value: PlatformProjectUnderstanding | null;
}>(16);

export const contentGraphCache = new LruCache<{
  catalogVersion: number;
  snapshot: PlatformContentGraph;
}>(8);

export const workRelationsCache = new LruCache<{
  platformRevision: number;
  items: PlatformWorkRelation[];
  lookupEntries?: PlatformContent[];
}>(32);

export const documentMarksCache = new LruCache<{
  readerRevision: number;
  marks: ReadingMark[];
  nextCursor: string | null;
  hasMore: boolean;
}>(32);

export function clearAllWorkspaceCaches(): void {
  notificationsCacheState.snapshot = null;
  notificationsCacheState.inFlight = null;
  notificationsCacheState.lastFetchedAt = 0;
  notificationsCacheState.fromStartup = false;
  contentDirectoryCache.clear();
  readerBookCache.state.clear();
  readerBookCache.contents.clear();
  readerBookCache.sections.clear();
  readerBookCache.marksBySection.clear();
  readerBookCache.pdfDocs.clear();
  readerBookCache.pdfThumbnails.clear();
  bookmarksCache.savedByUrl.clear();
  bookmarksCache.lists.clear();
  modelCatalogCache.clear();
  artifactVersionsCache.clear();
  directoriesListCache.lists.clear();
  directoriesListCache.inFlight.clear();
  composerPopoverCache.clear();
  scriptEditorCache.clear();
  profileStartupCache.clear();
  sessionEvaluationStartupCache.clear();
  projectOverviewCache.clear();
  projectUnderstandingCache.clear();
  contentGraphCache.clear();
  workRelationsCache.clear();
  documentMarksCache.clear();
}

/**
 * Synchronously clears all in-memory projections when identity, CSRF, or
 * protectedReadGeneration changes (or drops to disconnected null).
 */
export function syncWorkspaceCacheScope(scope: string | null): boolean {
  if (scope === activeScopeKey) return false;
  clearAllWorkspaceCaches();
  activeScopeKey = scope;
  return true;
}

if (typeof window !== "undefined") {
  window.addEventListener("morphz:models-changed", () => {
    modelCatalogCache.clear();
  });
}
