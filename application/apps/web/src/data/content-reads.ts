import type {
  Artifact,
  Workspace,
} from "../../../../packages/core/src/model.js";
import type {
  PlatformClient,
  PlatformContent,
  ScriptLibraryEntry,
} from "../platform-client.js";
import {
  readContentArtifact,
  readTaskArtifact,
  scriptLibraryEntryFromContent,
  taskArtifactFromHead,
  workspaceProject,
  type PlatformNavigationCache,
} from "../platform-workspace-view.js";
import { RequestError } from "../application-transport.js";
import { t } from "../i18n/index.js";

export type ContentReadProjection = { csrfToken: string; workspace: Workspace };
export type ContentReadPorts<Projection extends ContentReadProjection> = {
  platform: { readonly current: PlatformClient | null };
  current: { readonly current: Projection | null };
  protectedReadGeneration: { readonly current: number };
  catalogCache: { readonly current: PlatformNavigationCache | null };
  publishCatalog: (entries: PlatformContent[]) => void;
  publishScriptLibrary: (entries: ScriptLibraryEntry[]) => void;
  publishArtifact: (projection: Projection) => void;
  refresh: () => Promise<boolean>;
};

/** The original authorized content read family over Client's borrowed refs.
 * Construction is inert. Client retains identity, refresh and cache clearing;
 * publication ports preserve its synchronous current-before-React order.
 */
export function createContentReads<Projection extends ContentReadProjection>(
  options: ContentReadPorts<Projection>,
) {
  const {
    platform,
    current,
    protectedReadGeneration,
    catalogCache,
    publishCatalog,
    publishScriptLibrary,
    publishArtifact,
    refresh,
  } = options;
  async function listContentPage(
    options: Parameters<PlatformClient["content"]>[0],
    signal?: AbortSignal,
  ) {
    const source = platform.current;
    if (!source) throw new Error(t("library.data.catalogUnavailable"));
    return source.content(options, signal);
  }
  async function countContent(
    options: Parameters<PlatformClient["contentCounts"]>[0],
    signal?: AbortSignal,
  ) {
    const source = platform.current;
    if (!source) throw new Error(t("library.data.catalogUnavailable"));
    return source.contentCounts(options, signal);
  }
  async function readProjectUnderstanding(
    projectId: string,
    revision?: number,
    signal?: AbortSignal,
  ) {
    const source = platform.current;
    if (!source) throw new Error(t("library.data.understandingUnavailable"));
    return source.projectUnderstanding(projectId, revision, signal);
  }
  function rememberContent(entry: PlatformContent, generation: string) {
    if (current.current?.csrfToken !== generation) return;
    const cache = catalogCache.current;
    if (!cache) return;
    const existing = cache.value.contents.find((item) => item.id === entry.id);
    if (
      existing?.revision === entry.revision &&
      existing.projectId === entry.projectId &&
      existing.title === entry.title &&
      existing.observedVersionRef === entry.observedVersionRef
    ) {
      if (
        existing.appId !== "morphz.script-studio" ||
        existing.kind !== "script" ||
        existing.availability !== "available" ||
        cache.value.headContents.some((item) => item.id === existing.id) ||
        (cache.value.contents.at(-1)?.id === existing.id &&
          cache.value.contents.filter(
            (item) =>
              !cache.value.headContents.some((head) => head.id === item.id),
          ).length <= 150)
      ) {
        publishScriptLibrary(cache.value.scriptLibrary);
        return;
      }
      // Reconfirm the cached original, not ignored incoming metadata. Keep the
      // latest explicit script reference inside the bounded refresh budget.
      entry = existing;
    }
    const headContents = cache.value.headContents.map((item) =>
      item.id === entry.id ? entry : item,
    );
    const headIds = new Set(headContents.map((item) => item.id));
    const references = cache.value.contents
      .filter((item) => !headIds.has(item.id) && item.id !== entry.id)
      .slice(-149);
    if (!headIds.has(entry.id)) references.push(entry);
    const contents = [...headContents, ...references];
    cache.value = {
      ...cache.value,
      headContents,
      contents,
      scriptLibrary: contents
        .filter(
          (item) =>
            item.appId === "morphz.script-studio" &&
            item.kind === "script" &&
            item.availability === "available",
        )
        .map(scriptLibraryEntryFromContent),
    };
    publishScriptLibrary(cache.value.scriptLibrary);
    publishCatalog(contents);
  }
  /** A link can arrive before the corresponding navigation invalidation. */
  async function resolveProjectReference(id: string) {
    const identity = current.current;
    const source = platform.current;
    const generation = protectedReadGeneration.current;
    if (!identity || !source || source.boot.csrfToken !== identity.csrfToken)
      throw new Error(t("library.data.projectUnreadable"));
    const project = await source.project(id, AbortSignal.timeout(15000));
    const latest = current.current;
    if (
      generation !== protectedReadGeneration.current ||
      latest?.csrfToken !== identity.csrfToken ||
      project.id !== id ||
      project.deletedAt ||
      project.kind !== "project"
    )
      throw new Error(t("library.data.projectUnavailable"));
    const existing = latest.workspace.projects.find((item) => item.id === id);
    if (existing && (existing.revision ?? 0) >= project.revision) {
      if (existing.deletedAt) throw new Error(t("library.data.projectDeleted"));
      return;
    }
    function replace<T extends { id: string }>(rows: T[], value: T): T[] {
      return rows.some((row) => row.id === id)
        ? rows.map((row) => (row.id === id ? value : row))
        : [...rows, value];
    }
    const cache = catalogCache.current;
    if (cache)
      cache.value = {
        ...cache.value,
        projects: replace(cache.value.projects, project),
      };
    publishArtifact({
      ...latest,
      workspace: {
        ...latest.workspace,
        revision: latest.workspace.revision + 1,
        projects: replace(latest.workspace.projects, workspaceProject(project)),
      },
    });
  }

  async function loadTask(id: string, fullHistory: boolean, revision?: number) {
    const identity = current.current;
    const source = platform.current;
    const generation = protectedReadGeneration.current;
    if (!identity || !source || source.boot.csrfToken !== identity.csrfToken)
      throw new Error(t("library.data.taskIdentityChanged"));
    const checkRead = () => {
      if (
        generation !== protectedReadGeneration.current ||
        identity.csrfToken !== current.current?.csrfToken
      )
        throw new Error(t("library.data.taskScopeChanged"));
    };
    const signal = AbortSignal.timeout(15000);
    const head = await source.taskHead(id, signal);
    checkRead();
    if (head.id !== id) throw new Error(t("library.data.taskLinkMismatch"));
    const full = fullHistory
      ? await readTaskArtifact(source, head, true, signal)
      : taskArtifactFromHead(head);
    checkRead();
    if (revision && revision > full.revision)
      throw new Error(t("library.data.taskVersionNotIndexed"));
    const latest = current.current;
    if (!latest || latest.csrfToken !== identity.csrfToken)
      throw new Error(t("library.data.taskIdentityChanged"));
    const previous = latest.workspace.artifacts.find((item) => item.id === id);
    if (
      previous &&
      (previous.content.kind !== "task" || previous.revision > full.revision)
    )
      throw new Error(t("library.data.taskChanged"));
    if (
      !fullHistory &&
      previous?.revision === head.revision &&
      previous.updatedAt === head.updatedAt &&
      previous.projectId === head.projectId
    )
      return previous;
    const cache = catalogCache.current;
    if (cache)
      cache.value = {
        ...cache.value,
        tasks: [...cache.value.tasks.filter((task) => task.id !== id), head],
      };
    const updated = {
      ...latest,
      workspace: {
        ...latest.workspace,
        revision: latest.workspace.revision + 1,
        artifacts: [
          ...latest.workspace.artifacts.filter(
            (artifact) => artifact.id !== id,
          ),
          full,
        ],
      },
    };
    publishArtifact(updated);
    return full;
  }

  async function resolveArtifact(id: string, revision?: number) {
    const readGeneration = protectedReadGeneration.current;
    const readIdentity = current.current?.csrfToken;
    const checkRead = () => {
      if (
        protectedReadGeneration.current !== readGeneration ||
        current.current?.csrfToken !== readIdentity
      )
        throw new Error(t("library.data.contentScopeChanged"));
    };
    const task = catalogCache.current?.value.tasks.find(
      (item) => item.id === id,
    );
    const existing = current.current?.workspace.artifacts.find(
      (artifact) => artifact.id === id,
    );
    if (
      task &&
      existing?.content.kind === "task" &&
      existing.revision === task.revision &&
      existing.versions.length < task.revision
    ) {
      const identity = current.current;
      const source = platform.current;
      if (!identity || !source || source.boot.csrfToken !== identity.csrfToken)
        throw new Error(t("library.data.taskIdentityChanged"));
      const full = await readTaskArtifact(
        source,
        task,
        true,
        AbortSignal.timeout(15000),
      );
      checkRead();
      const latest = current.current;
      if (!latest || latest.csrfToken !== identity.csrfToken)
        throw new Error(t("library.data.taskIdentityChanged"));
      const currentTask = latest.workspace.artifacts.find(
        (artifact) => artifact.id === id,
      );
      if (
        currentTask?.revision !== full.revision ||
        currentTask.projectId !== full.projectId ||
        currentTask.updatedAt !== task.updatedAt
      ) {
        await refresh();
        checkRead();
        return current.current?.workspace.artifacts.find(
          (artifact) => artifact.id === id,
        );
      }
      const updated = {
        ...latest,
        workspace: {
          ...latest.workspace,
          revision: latest.workspace.revision + 1,
          artifacts: latest.workspace.artifacts.map((artifact) =>
            artifact.id === id ? full : artifact,
          ),
        },
      };
      publishArtifact(updated);
      return full;
    }
    if (task && existing) {
      checkRead();
      return existing;
    }
    const identity = current.current;
    const source = platform.current;
    if (identity && source && source.boot.csrfToken === identity.csrfToken) {
      // Explicit opens must consult the current authorized directory, even
      // when a previously opened object is cached in the presentation model.
      let entry;
      try {
        entry = await source.getContent(id);
        checkRead();
      } catch (error) {
        checkRead();
        if (!(error instanceof RequestError) || error.status !== 404)
          throw error;
        // Tasks are Platform objects, not entries in the content catalog.
        // A message link can open one without loading the entire task list.
        return loadTask(id, true, revision);
      }
      checkRead();
      rememberContent(entry, identity.csrfToken);
      if (entry && entry.availability !== "available")
        throw new Error(t("library.data.contentOriginalUnavailable"));
      if (entry && ["morphz.objects", "morphz.reader"].includes(entry.appId)) {
        const sameOriginal =
          existing?.content.kind !== "task" &&
          existing?.revision.toString() === entry.observedVersionRef;
        const currentArtifact = sameOriginal
          ? {
              ...existing,
              projectId: entry.projectId,
              catalogRevision: entry.revision,
              title: entry.title,
              updatedAt: entry.updatedAt,
            }
          : await readContentArtifact(
              source,
              entry,
              AbortSignal.timeout(15000),
            );
        checkRead();
        if (!currentArtifact)
          throw new Error(t("library.data.contentOriginalTempUnavailable"));
        if (revision && revision > currentArtifact.revision)
          throw new Error(t("library.data.contentVersionNotIndexed"));
        const hasRequestedVersion =
          !revision ||
          revision === currentArtifact.revision ||
          currentArtifact.versions.some(
            (version) => version.revision === revision,
          );
        if (
          sameOriginal &&
          existing?.catalogRevision === entry.revision &&
          existing.projectId === entry.projectId &&
          existing.title === entry.title &&
          existing.updatedAt === entry.updatedAt &&
          hasRequestedVersion
        )
          return currentArtifact;
        const historical =
          revision && !hasRequestedVersion
            ? await readContentArtifact(
                source,
                entry,
                AbortSignal.timeout(15000),
                revision,
              )
            : null;
        checkRead();
        if (revision && !hasRequestedVersion && !historical)
          throw new Error(t("library.data.contentVersionTempUnavailable"));
        const latest = current.current;
        if (!latest || latest.csrfToken !== identity.csrfToken)
          throw new Error(t("library.data.contentIdentityChanged"));
        const latestEntry = catalogCache.current?.value.contents.find(
          (item) => item.id === id,
        );
        if (
          latestEntry &&
          (latestEntry.revision > entry.revision ||
            (latestEntry.revision === entry.revision &&
              (latestEntry.projectId !== entry.projectId ||
                latestEntry.observedVersionRef !== entry.observedVersionRef)))
        )
          throw new Error(t("library.data.contentCatalogChanged"));
        const latestArtifact = latest.workspace.artifacts.find(
          (artifact) => artifact.id === id,
        );
        // A refresh can publish the same authorized move while getContent
        // is in flight. Reuse that exact projection without overwriting it.
        if (
          latestArtifact &&
          existing &&
          sameOriginal &&
          latestArtifact.projectId !== existing.projectId &&
          latestArtifact.projectId === entry.projectId &&
          latestArtifact.catalogRevision === entry.revision &&
          latestArtifact.revision === existing.revision &&
          latestArtifact.providerRevision === entry.providerRevision &&
          latestArtifact.providerRevision === existing.providerRevision &&
          latestArtifact.content.kind === existing.content.kind &&
          latestArtifact.title === entry.title &&
          latestArtifact.updatedAt === entry.updatedAt &&
          (!revision ||
            revision === latestArtifact.revision ||
            latestArtifact.versions.some(
              (version) => version.revision === revision,
            ))
        )
          return latestArtifact;
        if (
          latestArtifact &&
          existing &&
          (latestArtifact.revision !== existing.revision ||
            latestArtifact.projectId !== existing.projectId)
        )
          throw new Error(t("library.data.contentChanged"));
        const versions = new Map(
          [
            ...(latestArtifact?.versions ?? []),
            ...currentArtifact.versions,
            ...(historical?.versions ?? []),
          ].map((version) => [version.revision, version]),
        );
        const resolved: Artifact = {
          ...currentArtifact,
          versions: [...versions.values()].sort(
            (a, b) => a.revision - b.revision,
          ),
        };
        const updated = {
          ...latest,
          workspace: {
            ...latest.workspace,
            revision: latest.workspace.revision + 1,
            artifacts: [
              ...latest.workspace.artifacts.filter(
                (artifact) => artifact.id !== id,
              ),
              resolved,
            ],
          },
        };
        publishArtifact(updated);
        return resolved;
      }
    }
    if (!current.current?.workspace.artifacts.some((a) => a.id === id)) {
      await refresh();
      checkRead();
      // An in-flight poll may predate the object returned by search.
      if (!current.current?.workspace.artifacts.some((a) => a.id === id)) {
        await refresh();
        checkRead();
      }
    }
    checkRead();
    return current.current?.workspace.artifacts.find((a) => a.id === id);
  }
  async function resolveCatalogContent(
    contentId: string,
    options: { includeDeleted?: boolean } = {},
  ) {
    const readGeneration = protectedReadGeneration.current;
    const identity = current.current;
    const source = platform.current;
    if (!identity || !source || source.boot.csrfToken !== identity.csrfToken)
      throw new Error(t("library.data.contentIdentityChanged"));
    try {
      const entry = await source.getContent(contentId, undefined, options);
      if (
        current.current?.csrfToken !== identity.csrfToken ||
        protectedReadGeneration.current !== readGeneration
      )
        throw new Error(t("library.data.contentIdentityChanged"));
      rememberContent(entry, identity.csrfToken);
      return entry;
    } catch (error) {
      if (error instanceof RequestError && error.status === 404) return null;
      throw error;
    }
  }
  return {
    listContentPage,
    countContent,
    readProjectUnderstanding,
    rememberContent,
    resolveProjectReference,
    resolveTaskReference: (id: string) => loadTask(id, false),
    resolveArtifact,
    resolveCatalogContent,
  };
}
