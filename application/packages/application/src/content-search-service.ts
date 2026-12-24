import { DomainError } from "../../core/src/model.js";
import {
  searchExcerpt,
  searchSchema,
  searchTerms,
  contentText,
  type SearchHit,
  type SearchResult,
} from "../../core/src/retrieval.js";
import type { ObjectsStore } from "../../objects/src/store.js";
import type {
  ApplicationProviderRoute,
  ContentRow,
  PlatformActor,
  PlatformStore,
} from "../../platform/src/store.js";
import type { PlatformWorkService } from "./platform-work-service.js";

export type ReaderSearchProvider = {
  searchBookChunks(request: {
    tenantId: string;
    allowedBookIds: string[];
    query: string;
    limit?: number;
  }): Promise<
    Array<{
      bookId: string;
      bookRevision: number;
      readingSourceId: string;
      sectionId: string;
      chunkIndex: number;
      snippet: string;
    }>
  >;
};

export type CognitiveAppSearchProvider = {
  listSearchableApps(
    actor: PlatformActor,
    options?: { readonly appIds?: readonly string[]; readonly limit?: number },
  ): Promise<
    Array<{
      readonly appId: string;
      readonly version: string;
      readonly definitionHash: string;
      readonly connectionId: string;
      readonly instanceId: string;
      readonly searchOperationId: string;
      readonly grantRevision: number;
      readonly connectionRevision: number;
    }>
  >;
  searchApp(
    actor: PlatformActor,
    app: {
      readonly appId: string;
      readonly version: string;
      readonly definitionHash: string;
      readonly connectionId: string;
      readonly searchOperationId: string;
      readonly grantRevision: number;
      readonly connectionRevision: number;
    },
    input: {
      readonly projectId?: string;
      readonly query: string;
      readonly limit: number;
    },
    signal?: AbortSignal,
  ): Promise<
    Array<{
      readonly objectId: string;
      readonly versionRef: string;
      readonly snippet: string;
    }>
  >;
};

type SearchDomain = {
  platform: PlatformStore;
  objects: ObjectsStore;
  work: PlatformWorkService;
  objectsInstanceId: string;
  provider: () => ApplicationProviderRoute;
  // Host-resolved metadata only. A document grant does not grant access to
  // the owner's personal apps, project instructions or membership list.
  collaboratorCatalog?: { projectId: string; title: string };
  reader?: ReaderSearchProvider;
  readerInstanceId?: string;
  cognitiveApps?: CognitiveAppSearchProvider;
};

// PostgreSQL COLLATE C and SQLite BINARY order valid text by Unicode scalar
// value, not locale or UTF-16 surrogate pairs. IDs use the same tie-breaker.
function compareText(a: string, b: string): number {
  const left = a[Symbol.iterator]();
  const right = b[Symbol.iterator]();
  while (true) {
    const x = left.next(),
      y = right.next();
    if (x.done || y.done) return Number(y.done) - Number(x.done);
    const comparison = x.value.codePointAt(0)! - y.value.codePointAt(0)!;
    if (comparison) return comparison;
  }
}

type BodyMatch = {
  objectId: string;
  revision: number;
  titleMatch: 0 | 1;
  catalogRevision: number;
  contentId: string;
  projectId: string;
  title: string;
  kind: SearchHit["kind"];
  createdAt: string;
  updatedAt: string;
  isReader?: boolean;
  appId?: string;
  appInstanceId?: string;
  observedVersionRef?: string;
  snippet?: string;
};

/** Federate two owners without putting app body text in Platform. Objects
 * supplies indexed candidates; Platform alone decides current visibility,
 * project association and whether the exact version has been projected.
 */
export async function searchContent(
  domain: SearchDomain,
  actor: PlatformActor,
  raw: unknown,
): Promise<SearchResult> {
  const request = searchSchema.parse(raw);
  const catalog = domain.collaboratorCatalog;
  if (catalog && catalog.projectId !== request.projectId)
    throw new DomainError("forbidden", "只能在授权资料范围内搜索。");
  const authorize = () => catalog
    ? domain.platform.authorizeApplicationProject(
        actor, domain.objectsInstanceId, "morphz.objects", catalog.projectId, domain.provider(),
      )
    : domain.platform.authorizePersonalApplicationAtRoute(
        actor, domain.objectsInstanceId, "morphz.objects", domain.provider(),
      );
  const owner = await authorize();
  // This also validates an explicitly requested project, even when the app
  // or type filter means there can be no Objects body result.
  const titles = await domain.work.searchContentTitles(actor, {
    ...request,
    ...(request.includeTitles ? {} : { offset: 0, limit: 1 }),
  });
  const terms = searchTerms(request.query);
  const wantedTitleIds = new Set(
    request.includeTitles ? titles.hits.map((hit) => hit.artifactId) : [],
  );
  const titleQuotes = new Map<string, string>();
  const selectedBodies: BodyMatch[] = [];
  const bodyOffset = request.includeTitles
    ? Math.max(0, request.offset - titles.total)
    : request.offset;
  const bodyLimit =
    request.limit - (request.includeTitles ? titles.hits.length : 0);
  const objectKinds = [
    "document",
    "image",
    "interactive",
    "pdf",
    "publication",
    "website",
  ];
  const searchBodies =
    (!request.appIds || request.appIds.includes("morphz.objects")) &&
    (!request.kind || objectKinds.includes(request.kind)) &&
    (!request.kinds ||
      request.kinds.some((kind) => objectKinds.includes(kind)));
  let bodyTotal = 0;
  let scanned = 0;
  let after: Parameters<ObjectsStore["searchCandidates"]>[0]["after"];
  while (searchBodies) {
    const candidates = await domain.objects.searchCandidates({
      tenantId: owner.tenantId,
      query: request.query,
      limit: 50,
      includeBody: request.includeTitles,
      ...(after ? { after } : {}),
    });
    if (!candidates.length) break;
    scanned += candidates.length;
    if (scanned > 10_000)
      throw new DomainError("invalid", "匹配内容过多，请缩小搜索范围后重试。");
    const visible = await domain.platform.listContent(actor, {
      appId: "morphz.objects",
      appObjectIds: candidates.map((candidate) => candidate.objectId),
      availability: "available",
      ...(request.archived ? { archived: request.archived } : {}),
      ...(request.projectId ? { projectId: request.projectId } : {}),
      ...(request.kind ? { kind: request.kind } : {}),
      ...(request.kinds ? { kinds: request.kinds } : {}),
      limit: 50,
    });
    const byObject = new Map(
      visible
        .filter((entry) => entry.instance_id === domain.objectsInstanceId)
        .map((entry) => [entry.app_object_id, entry]),
    );
    for (const candidate of candidates) {
      const entry = byObject.get(candidate.objectId);
      if (
        !entry ||
        entry.observed_version_ref !== String(candidate.revision) ||
        entry.title !== candidate.title
      )
        continue;
      const titleMatch = terms.every((term) =>
        entry.title.toLocaleLowerCase().includes(term),
      );
      if (titleMatch) {
        if (wantedTitleIds.has(entry.content_id))
          titleQuotes.set(entry.content_id, candidate.body);
        continue;
      }
      // Sorting is performed over bounded metadata only. Retaining every
      // candidate body until the final page would multiply large originals.
      if (
        request.sort ||
        (bodyTotal >= bodyOffset && selectedBodies.length < bodyLimit)
      )
        selectedBodies.push({
          objectId: candidate.objectId,
          revision: candidate.revision,
          titleMatch: candidate.titleMatch,
          catalogRevision: entry.revision,
          contentId: entry.content_id,
          projectId: entry.project_id,
          title: entry.title,
          kind: entry.kind as SearchHit["kind"],
          createdAt: entry.created_at,
          updatedAt: entry.updated_at,
        });
      bodyTotal++;
    }
    if (
      !request.sort &&
      bodyTotal >= bodyOffset + bodyLimit + 1 &&
      (titleQuotes.size >= wantedTitleIds.size ||
        scanned >= Math.max(200, (bodyOffset + bodyLimit) * 3))
    )
      break;
    const last = candidates.at(-1)!;
    after = {
      objectId: last.objectId,
      updatedAt: last.updatedAt,
      titleMatch: last.titleMatch,
    };
    if (candidates.length < 50) break;
  }
  const searchReader = Boolean(
    domain.reader &&
      (!request.appIds || request.appIds.includes("morphz.reader")) &&
      (!request.kind || request.kind === "publication") &&
      (!request.kinds || request.kinds.includes("publication")),
  );
  if (searchReader && domain.reader) {
    let readerBefore: { key: string; contentId: string } | undefined;
    for (let pageIndex = 0; pageIndex < 10; pageIndex++) {
      const authorizedBooks = await domain.platform.listContent(actor, {
        appId: "morphz.reader",
        availability: "available",
        ...(request.archived ? { archived: request.archived } : {}),
        ...(request.projectId ? { projectId: request.projectId } : {}),
        sort: "created",
        limit: 50,
        ...(readerBefore ? { before: readerBefore } : {}),
      });
      if (!authorizedBooks.length) break;
      const byBookId = new Map<string, ContentRow>();
      for (const entry of authorizedBooks) {
        if (
          domain.readerInstanceId &&
          entry.instance_id !== domain.readerInstanceId
        )
          continue;
        byBookId.set(entry.app_object_id, entry);
      }
      if (byBookId.size) {
        const readerHits = await domain.reader.searchBookChunks({
          tenantId: owner.tenantId,
          allowedBookIds: [...byBookId.keys()],
          query: request.query,
          limit: 50,
        });
        for (const hit of readerHits) {
          const entry = byBookId.get(hit.bookId);
          if (
            !entry ||
            entry.observed_version_ref !== String(hit.bookRevision) ||
            entry.availability !== "available"
          )
            continue;
          const titleMatch = terms.every((term) =>
            entry.title.toLocaleLowerCase().includes(term),
          );
          if (titleMatch) {
            if (
              wantedTitleIds.has(entry.content_id) &&
              !titleQuotes.has(entry.content_id)
            )
              titleQuotes.set(entry.content_id, hit.snippet);
            continue;
          }
          if (
            request.sort ||
            (bodyTotal >= bodyOffset && selectedBodies.length < bodyLimit)
          ) {
            selectedBodies.push({
              objectId: hit.bookId,
              revision: hit.bookRevision,
              titleMatch: 0,
              catalogRevision: entry.revision,
              contentId: entry.content_id,
              projectId: entry.project_id,
              title: entry.title,
              kind: entry.kind as SearchHit["kind"],
              createdAt: entry.created_at,
              updatedAt: entry.updated_at,
              isReader: true,
              snippet: hit.snippet,
            });
          }
          bodyTotal++;
        }
      }
      if (authorizedBooks.length < 50) break;
      const last = authorizedBooks.at(-1)!;
      readerBefore = { key: last.created_at, contentId: last.content_id };
    }
  }
  if (domain.cognitiveApps) {
    let searchableApps: Awaited<
      ReturnType<CognitiveAppSearchProvider["listSearchableApps"]>
    > = [];
    try {
      searchableApps = await domain.cognitiveApps.listSearchableApps(actor, {
        ...(request.appIds?.length ? { appIds: request.appIds } : {}),
        limit: 16,
      });
    } catch {
      searchableApps = [];
    }
    const perAppResults = await Promise.all(
      searchableApps.map(async (app) => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 2500);
        try {
          const hits = await domain.cognitiveApps!.searchApp(
            actor,
            app,
            {
              ...(request.projectId ? { projectId: request.projectId } : {}),
              query: request.query,
              limit: 50,
            },
            controller.signal,
          );
          return { app, hits: hits.slice(0, 50) };
        } catch {
          return { app, hits: [] };
        } finally {
          clearTimeout(timer);
        }
      }),
    );
    for (const { app, hits } of perAppResults) {
      if (!hits.length) continue;
      const visible = await domain.platform.listContent(actor, {
        appId: app.appId,
        appObjectIds: hits.map((h) => h.objectId),
        availability: "available",
        ...(request.archived ? { archived: request.archived } : {}),
        ...(request.projectId ? { projectId: request.projectId } : {}),
        ...(request.kind ? { kind: request.kind } : {}),
        ...(request.kinds ? { kinds: request.kinds } : {}),
        limit: 50,
      });
      const byObject = new Map(
        visible
          .filter((entry) => entry.instance_id === app.instanceId)
          .map((entry) => [entry.app_object_id, entry]),
      );
      for (const hit of hits) {
        const entry = byObject.get(hit.objectId);
        if (
          !entry ||
          entry.observed_version_ref !== hit.versionRef ||
          entry.availability !== "available"
        ) {
          continue;
        }
        const titleMatch = terms.every((term) =>
          entry.title.toLocaleLowerCase().includes(term),
        );
        if (titleMatch) {
          if (
            wantedTitleIds.has(entry.content_id) &&
            !titleQuotes.has(entry.content_id)
          ) {
            titleQuotes.set(entry.content_id, hit.snippet);
          }
          continue;
        }
        if (
          request.sort ||
          (bodyTotal >= bodyOffset && selectedBodies.length < bodyLimit)
        ) {
          selectedBodies.push({
            objectId: hit.objectId,
            revision: 1,
            titleMatch: 0,
            catalogRevision: entry.revision,
            contentId: entry.content_id,
            projectId: entry.project_id,
            title: entry.title,
            kind: entry.kind as SearchHit["kind"],
            createdAt: entry.created_at,
            updatedAt: entry.updated_at,
            appId: app.appId,
            appInstanceId: app.instanceId,
            observedVersionRef: hit.versionRef,
            snippet: hit.snippet,
          });
        }
        bodyTotal++;
      }
    }
  }
  // The route may have moved while the two independent stores were queried.
  // An exact open rechecks the app version again before attaching a quote.
  await authorize();
  if (request.sort)
    selectedBodies.sort((a, b) => {
      const sort = request.sort!;
      if (sort === "title")
        return (
          compareText(a.title, b.title) || compareText(a.contentId, b.contentId)
        );
      const key = sort === "created" ? "createdAt" : "updatedAt";
      return (
        compareText(b[key], a[key]) || compareText(b.contentId, a.contentId)
      );
    });
  const bodyPage = request.sort
    ? selectedBodies.slice(bodyOffset, bodyOffset + bodyLimit)
    : selectedBodies;
  const projectTitles = new Map<string, string>();
  for (const row of bodyPage) {
    if (!projectTitles.has(row.projectId)) {
      projectTitles.set(
        row.projectId,
        catalog?.title ?? (await domain.platform.getProject(actor, row.projectId)).title,
      );
    }
  }
  const bodyHits: SearchHit[] = new Array(bodyPage.length);
  let bodyCursor = 0;
  await Promise.all(
    Array.from({ length: Math.min(4, bodyPage.length) }, async () => {
      while (bodyCursor < bodyPage.length) {
        const index = bodyCursor++;
        const row = bodyPage[index]!;
        // Candidates are an app-owned disposable index, never an access grant.
        // Hydrate only this page from the exact immutable original and recheck the
        // live catalog after reading it; a changed page must be searched again.
        if (row.appId && row.appInstanceId && row.observedVersionRef !== undefined) {
          const current = await domain.platform.content(actor, row.contentId);
          if (
            current.revision !== row.catalogRevision ||
            current.app_id !== row.appId ||
            current.instance_id !== row.appInstanceId ||
            current.app_object_id !== row.objectId ||
            current.observed_version_ref !== row.observedVersionRef ||
            current.title !== row.title ||
            current.project_id !== row.projectId ||
            current.kind !== row.kind ||
            current.availability !== "available"
          ) {
            throw new DomainError("conflict", "内容已变化，请重新搜索。");
          }
          const projectTitle = projectTitles.get(row.projectId)!;
          const bodyTerms = terms.filter(
            (term) => !row.title.toLocaleLowerCase().includes(term),
          );
          bodyHits[index] = {
            artifactId: row.contentId,
            projectId: row.projectId,
            projectTitle,
            title: row.title,
            kind: row.kind,
            revision: 1,
            ...searchExcerpt(
              row.snippet ?? "",
              bodyTerms.length ? bodyTerms : terms,
            ),
            matchedIn:
              request.includeTitles && row.titleMatch ? "title" : "content",
            createdAt: row.createdAt,
            updatedAt: row.updatedAt,
            archivedAt: current.archived_at ?? null,
            source: null,
          };
          continue;
        }
        if (row.isReader) {
          const current = await domain.platform.content(actor, row.contentId);
          if (
            current.revision !== row.catalogRevision ||
            current.app_object_id !== row.objectId ||
            (domain.readerInstanceId &&
              current.instance_id !== domain.readerInstanceId) ||
            current.observed_version_ref !== String(row.revision) ||
            current.title !== row.title ||
            current.project_id !== row.projectId ||
            current.kind !== row.kind ||
            current.availability !== "available"
          )
            throw new DomainError("conflict", "内容已变化，请重新搜索。");
          const projectTitle = projectTitles.get(row.projectId)!;
          const bodyTerms = terms.filter(
            (term) => !row.title.toLocaleLowerCase().includes(term),
          );
          bodyHits[index] = {
            artifactId: row.contentId,
            projectId: row.projectId,
            projectTitle,
            title: row.title,
            kind: row.kind,
            revision: row.revision,
            ...searchExcerpt(
              row.snippet ?? "",
              bodyTerms.length ? bodyTerms : terms,
            ),
            matchedIn:
              request.includeTitles && row.titleMatch ? "title" : "content",
            createdAt: row.createdAt,
            updatedAt: row.updatedAt,
            archivedAt: current.archived_at ?? null,
            source: null,
          };
          continue;
        }
        const original = await domain.objects.readObject({
          credential: actor.credential,
          objectId: row.objectId,
          revision: row.revision,
        });
        const rechecked = await domain.platform.content(actor, row.contentId);
        if (
          original.headRevision !== row.revision ||
          original.revision !== row.revision ||
          original.title !== row.title ||
          original.projectId !== row.projectId ||
          original.observedVersionRef !== String(row.revision) ||
          rechecked.revision !== row.catalogRevision ||
          rechecked.app_object_id !== row.objectId ||
          rechecked.instance_id !== domain.objectsInstanceId ||
          rechecked.observed_version_ref !== String(row.revision) ||
          rechecked.title !== row.title ||
          rechecked.project_id !== row.projectId ||
          rechecked.kind !== row.kind ||
          rechecked.availability !== "available"
        )
          throw new DomainError("conflict", "内容已变化，请重新搜索。");
        const projectTitle = projectTitles.get(row.projectId)!;
        const bodyTerms = terms.filter(
          (term) => !row.title.toLocaleLowerCase().includes(term),
        );
        bodyHits[index] = {
          artifactId: row.contentId,
          projectId: row.projectId,
          projectTitle,
          title: row.title,
          kind: row.kind,
          revision: row.revision,
          ...searchExcerpt(
            contentText(original.content),
            bodyTerms.length ? bodyTerms : terms,
          ),
          matchedIn:
            request.includeTitles && row.titleMatch ? "title" : "content",
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
          archivedAt: rechecked.archived_at ?? null,
          source: null,
        };
      }
    }),
  );
  const titleHits = (request.includeTitles ? titles.hits : []).map((hit) => {
    const body = titleQuotes.get(hit.artifactId);
    return body ? { ...hit, ...searchExcerpt(body, terms) } : hit;
  });
  const total = (request.includeTitles ? titles.total : 0) + bodyTotal;
  const hits = [...titleHits, ...bodyHits];
  return {
    hits,
    total,
    hasMore: request.offset + hits.length < total,
    workspaceRevision: titles.workspaceRevision,
  };
}
