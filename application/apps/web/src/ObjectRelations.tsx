import { useEffect, useRef, useState } from "react";
import { Link2, Pencil, Plus, X } from "lucide-react";
import type { Artifact, Workspace } from "../../../packages/core/src/model.js";
import type { WorkRelationKind } from "../../../packages/core/src/work-relations.js";
import type { WorkspaceClient } from "./client.js";
import type {
  PlatformContent,
  PlatformWorkRelation,
} from "./platform-client.js";
import { useContentDirectory } from "./useContentDirectory.js";
import { projectDisplayLabel } from "./project-display-label.js";
import { Button, Input, Select } from "./components/ui/index.js";
import { CollectionSearch } from "./CollectionSearch.js";
import {
  ALL_RELATION_KINDS,
  relationDirectionLabel,
  relationMeta,
} from "./features/content/relation-meta.js";
import {
  contentGraphCache,
  syncWorkspaceCacheScope,
  workRelationsCache,
  workspaceCacheScope,
} from "./cache/workspace-caches.js";
import { t, useLocale } from "./i18n/index.js";

/** Existing relationships stay visible; editing one is an explicit secondary action. */
export function ObjectRelations({
  artifact,
  state,
  client,
  onOpen,
}: {
  artifact: Artifact;
  state: Workspace;
  client: WorkspaceClient;
  onOpen(id: string): void;
}) {
  useLocale();
  const [editing, setEditing] = useState(false);
  const [target, setTarget] = useState("");
  const [relationKind, setRelationKind] =
    useState<WorkRelationKind>("references");
  const [relationReason, setRelationReason] = useState("");
  const [saving, setSaving] = useState(false);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [editingRelationId, setEditingRelationId] = useState<string | null>(
    null,
  );
  const [editKind, setEditKind] = useState<WorkRelationKind>("references");
  const [editReason, setEditReason] = useState("");
  const [updatingId, setUpdatingId] = useState<string | null>(null);
  const [loadError, setLoadError] = useState("");
  const [submitError, setSubmitError] = useState("");
  const [relations, setRelations] = useState<PlatformWorkRelation[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadedScope, setLoadedScope] = useState("");
  const [relationRetry, setRelationRetry] = useState(0);
  const [lookupRetry, setLookupRetry] = useState(0);
  const scope = `${client.boot?.csrfToken ?? ""}:${artifact.id}`;
  const clientRef = useRef(client);
  clientRef.current = client;
  const cacheScope = workspaceCacheScope(client);
  const cacheKey = cacheScope ? `${cacheScope}:${artifact.id}` : "";
  const platformRevision =
    client.domainChangeRevisions?.platform ?? client.workspaceChangeRevision;
  const [query, setQuery] = useState("");
  const directory = useContentDirectory(
    client,
    {
      availability: "available",
      query,
      sort: "updated",
    },
    editing,
  );
  useEffect(() => {
    const currentClient = clientRef.current;
    if (cacheScope) syncWorkspaceCacheScope(cacheScope);
    const cached =
      relationRetry === 0 && cacheKey
        ? workRelationsCache.get(cacheKey)
        : undefined;
    if (cached) {
      setRelations(cached.items);
      setLoadError("");
      setLoadedScope(scope);
      if (cached.platformRevision === platformRevision) {
        setLoading(false);
        return;
      }
    }
    const abort = new AbortController();
    setLoading(!cached);
    void currentClient.workRelationsFor(artifact.id, abort.signal).then(
      (value) => {
        if (!abort.signal.aborted) {
          if (cacheKey) {
            const existing = workRelationsCache.get(cacheKey);
            workRelationsCache.set(cacheKey, {
              platformRevision:
                currentClient.domainChangeRevisions?.platform ??
                currentClient.workspaceChangeRevision,
              items: value,
              lookupEntries: existing?.lookupEntries,
            });
          }
          setRelations(value);
          setLoadError("");
          setLoadedScope(scope);
          setLoading(false);
        }
      },
      (cause) => {
        if (!abort.signal.aborted) {
          setLoadError(
            cause instanceof Error
              ? cause.message
              : t("library.relations.loadFailed"),
          );
          setLoadedScope(scope);
          setLoading(false);
        }
      },
    );
    return () => abort.abort();
  }, [scope, cacheScope, cacheKey, platformRevision, relationRetry, artifact.id]);
  const visibleRelations = loadedScope === scope ? relations : [];
  const visibleError = loadedScope === scope ? loadError : "";
  const visibleLoading = loadedScope !== scope || loading;
  const relatedIds = new Set(
    visibleRelations.map((relation) =>
      relation.fromId === artifact.id ? relation.toId : relation.fromId,
    ),
  );
  const lookupIds = [...relatedIds].filter(
    (id) =>
      !state.artifacts.some(
        (entry) => entry.id === id && entry.content.kind === "task",
      ),
  );
  const lookupScope = JSON.stringify([
    scope,
    client.contentCatalogVersion,
    lookupIds,
    lookupRetry,
  ]);
  const [resolved, setResolved] = useState<{
    scope: string;
    entries: Map<string, PlatformContent>;
    error: string;
  }>({ scope: "", entries: new Map(), error: "" });
  useEffect(() => {
    const currentClient = clientRef.current;
    if (!lookupIds.length) {
      setResolved({ scope: lookupScope, entries: new Map(), error: "" });
      return;
    }
    if (lookupRetry === 0 && cacheKey) {
      const cached = workRelationsCache.get(cacheKey);
      if (cached?.lookupEntries && cached.lookupEntries.length > 0) {
        const cachedMap = new Map(
          cached.lookupEntries.map((entry) => [entry.id, entry] as const),
        );
        if (lookupIds.every((id) => cachedMap.has(id))) {
          setResolved({ scope: lookupScope, entries: cachedMap, error: "" });
          return;
        }
      }
    }
    const abort = new AbortController();
    void (async () => {
      const entries = new Map<string, PlatformContent>();
      try {
        const chunks: string[][] = [];
        for (let index = 0; index < lookupIds.length; index += 50) {
          chunks.push(lookupIds.slice(index, index + 50));
        }
        const pages = await Promise.all(
          chunks.map((chunk) =>
            currentClient.listContentPage(
              {
                contentIds: chunk,
                archived: "all",
                includeDeleted: true,
                limit: chunk.length,
              },
              abort.signal,
            ),
          ),
        );
        if (abort.signal.aborted) return;
        for (const page of pages) {
          for (const entry of page.items) entries.set(entry.id, entry);
        }
        if (cacheKey) {
          const existing = workRelationsCache.get(cacheKey);
          workRelationsCache.set(cacheKey, {
            platformRevision:
              existing?.platformRevision ??
              currentClient.domainChangeRevisions?.platform ??
              currentClient.workspaceChangeRevision,
            items: existing?.items ?? relations,
            lookupEntries: [...entries.values()],
          });
        }
        if (!abort.signal.aborted)
          setResolved({ scope: lookupScope, entries, error: "" });
      } catch (cause) {
        if (!abort.signal.aborted)
          setResolved({
            scope: lookupScope,
            entries,
            error:
              cause instanceof Error
                ? cause.message
                : t("library.relations.titlesUnavailable"),
          });
      }
    })();
    return () => {
      abort.abort();
    };
  }, [lookupScope]);
  const related = visibleRelations.flatMap((relation) => {
    const outgoing = relation.fromId === artifact.id;
    const id = outgoing
      ? relation.toId
      : relation.toId === artifact.id
        ? relation.fromId
        : null;
    const object =
      state.artifacts.find(
        (entry) => entry.id === id && entry.content.kind === "task",
      ) ??
      (resolved.scope === lookupScope ? resolved.entries.get(id ?? "") : null);
    return id ? [{ relation, outgoing, id, object }] : [];
  });
  type RelatedEntry = (typeof related)[number];
  const groupedRelated: Array<{
    peerId: string;
    object: RelatedEntry["object"];
    items: Array<{ relation: PlatformWorkRelation; outgoing: boolean }>;
  }> = [];
  const groupIndex = new Map<string, number>();
  for (const item of related) {
    const existingIdx = groupIndex.get(item.id);
    if (existingIdx !== undefined) {
      groupedRelated[existingIdx]!.items.push({
        relation: item.relation,
        outgoing: item.outgoing,
      });
    } else {
      groupIndex.set(item.id, groupedRelated.length);
      groupedRelated.push({
        peerId: item.id,
        object: item.object,
        items: [{ relation: item.relation, outgoing: item.outgoing }],
      });
    }
  }
  const search = query.trim().toLocaleLowerCase();
  const sortTs = (item: { updatedAt?: string; createdAt?: string }) =>
    item.updatedAt ?? item.createdAt ?? "";
  const projectLabelFor = (projectId?: string) => {
    if (!projectId || projectId === artifact.projectId) return undefined;
    const project = state.projects.find((p) => p.id === projectId);
    if (!project) return t("library.common.otherProject");
    return (
      projectDisplayLabel(project) ??
      (project.kind === "project"
        ? project.title
        : t("library.common.noProject"))
    );
  };
  const candidates = [
    ...state.artifacts.filter(
      (entry) =>
        entry.content.kind === "task" &&
        entry.title.toLocaleLowerCase().includes(search),
    ),
    ...directory.items,
  ]
    .filter((a) => a.id !== artifact.id)
    .sort((a, b) => {
      const aLinked = relatedIds.has(a.id) ? 1 : 0;
      const bLinked = relatedIds.has(b.id) ? 1 : 0;
      if (aLinked !== bLinked) return aLinked - bLinked;
      return sortTs(b).localeCompare(sortTs(a));
    });
  const canAdd = artifact.content.kind !== "task";
  const canUnlink =
    client.online && typeof client.unlinkWorkRelation === "function";
  const canUpdate =
    client.online && typeof client.updateWorkRelation === "function";
  async function linkTarget(targetId: string) {
    if (!targetId || saving) return;
    const cleanReason = relationReason.trim();
    const optimisticRelation: PlatformWorkRelation = {
      id: `pending:${targetId}:${Date.now()}`,
      fromId: artifact.id,
      toId: targetId,
      type: relationKind,
      ...(cleanReason ? { reason: cleanReason } : {}),
    };
    const previousRelations = relations;
    setTarget(targetId);
    setSaving(true);
    setSubmitError("");
    setRelations([...previousRelations, optimisticRelation]);
    setEditing(false);
    try {
      if (
        relationKind === "references" &&
        !cleanReason
      ) {
        await client.execute({
          type: "link-artifacts",
          fromId: artifact.id,
          toId: targetId,
          relation: "references",
        });
      } else {
        await client.linkWorkRelation({
          fromId: artifact.id,
          toId: targetId,
          kind: relationKind,
          ...(cleanReason ? { reason: cleanReason } : {}),
        });
      }
      const refreshed = await client.workRelationsFor(artifact.id);
      setRelations(refreshed);
      if (cacheKey) workRelationsCache.delete(cacheKey);
      contentGraphCache.clear();
      setTarget("");
      setQuery("");
      setRelationReason("");
      setRelationKind("references");
    } catch (cause) {
      setRelations(previousRelations);
      setEditing(true);
      setSubmitError(
        cause instanceof Error
          ? cause.message
          : t("library.relations.saveFailed"),
      );
    } finally {
      setSaving(false);
    }
  }
  async function saveRelationEdit(relationId: string) {
    if (!canUpdate || saving || updatingId || relationId.startsWith("pending:"))
      return;
    setUpdatingId(relationId);
    setSubmitError("");
    try {
      await client.updateWorkRelation({
        relationId,
        kind: editKind,
        reason: editReason.trim() || null,
      });
      const refreshed = await client.workRelationsFor(artifact.id);
      setRelations(refreshed);
      if (cacheKey) workRelationsCache.delete(cacheKey);
      contentGraphCache.clear();
      setEditingRelationId(null);
    } catch (cause) {
      setSubmitError(
        cause instanceof Error
          ? cause.message
          : t("library.relations.updateFailed"),
      );
    } finally {
      setUpdatingId(null);
    }
  }
  async function unlinkRelation(relation: PlatformWorkRelation) {
    if (
      !canUnlink ||
      saving ||
      removingId ||
      relation.id.startsWith("pending:")
    )
      return;
    const previousRelations = relations;
    setRemovingId(relation.id);
    setSubmitError("");
    if (editingRelationId === relation.id) setEditingRelationId(null);
    setRelations(previousRelations.filter((item) => item.id !== relation.id));
    try {
      await client.unlinkWorkRelation(relation.id);
      const refreshed = await client.workRelationsFor(artifact.id);
      setRelations(refreshed);
      if (cacheKey) workRelationsCache.delete(cacheKey);
      contentGraphCache.clear();
    } catch (cause) {
      setRelations(previousRelations);
      setSubmitError(
        cause instanceof Error
          ? cause.message
          : t("library.relations.removeFailed"),
      );
    } finally {
      setRemovingId(null);
    }
  }
  function beginEditRelation(relation: PlatformWorkRelation) {
    setSubmitError("");
    setEditingRelationId(relation.id);
    setEditKind(relation.type);
    setEditReason(relation.reason ?? "");
  }
  if (!groupedRelated.length && !canAdd && !visibleLoading && !visibleError)
    return null;
  return (
    <section
      className={`relations object-relations ${canAdd ? "" : "task-relations"}`}
      aria-label={t("library.relations.regionAria")}
    >
      <div className="relation-heading">
        <span>
          <Link2 aria-hidden="true" strokeWidth={1.75} />
          {groupedRelated.length
            ? t("library.relations.headingCount", {
                count: groupedRelated.length,
              })
            : t("library.relations.headingEmpty")}
        </span>
        {canAdd && (
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            className="relation-toggle-btn text-muted-foreground hover:bg-hover hover:text-ink"
            aria-label={
              editing
                ? t("library.relations.collapseTool")
                : t("library.relations.linkOther")
            }
            title={
              editing
                ? t("library.relations.collapseTool")
                : t("library.relations.linkOther")
            }
            aria-expanded={editing}
            onClick={() => {
              setSubmitError("");
              setEditing(!editing);
            }}
          >
            {editing ? (
              <X className="w-3.5 h-3.5" strokeWidth={1.75} aria-hidden="true" />
            ) : (
              <Plus className="w-3.5 h-3.5" strokeWidth={1.75} aria-hidden="true" />
            )}
          </Button>
        )}
      </div>
      {groupedRelated.length > 0 && (
        <div className="relation-list">
          {groupedRelated.map((group) => {
            const { peerId, object, items } = group;
            const isDeleted =
              !!object &&
              "availability" in object &&
              object.availability === "deleted";
            const label = isDeleted
              ? t("library.relations.purgedTitle", { title: object.title })
              : (object?.title ?? t("library.relations.objectUnavailable"));
            const otherProject = projectLabelFor(object?.projectId);
            const fullTitle = otherProject ? `${label} · ${otherProject}` : label;

            if (items.length === 1) {
              const { relation, outgoing } = items[0]!;
              const meta = relationMeta(relation.type);
              const showKind =
                relation.type !== "references" || Boolean(relation.reason);
              const isEditingThis = editingRelationId === relation.id;
              return (
                <div key={relation.id} className="relation-item-wrap">
                  <span className="relation-chip">
                    <Button
                      unstyled
                      type="button"
                      className="relation-chip-open"
                      disabled={!object || isDeleted}
                      title={
                        relation.reason
                          ? t("library.common.labelWithReason", {
                              title: fullTitle,
                              direction: relationDirectionLabel(
                                relation.type,
                                outgoing,
                              ),
                              reason: relation.reason,
                            })
                          : fullTitle
                      }
                      onClick={() => onOpen(peerId)}
                    >
                      <span>{label}</span>
                      {showKind && (
                        <span
                          className="relation-kind-pill"
                          data-kind={relation.type}
                        >
                          {meta.label}
                        </span>
                      )}
                      {otherProject && (
                        <span className="relation-chip-project">
                          {otherProject}
                        </span>
                      )}
                    </Button>
                    {relation.reason && !isEditingThis && (
                      <span
                        className="relation-chip-reason"
                        title={relation.reason}
                      >
                        {relation.reason}
                      </span>
                    )}
                    {canUpdate && !relation.id.startsWith("pending:") && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        className="relation-chip-edit"
                        disabled={saving || updatingId === relation.id}
                        aria-label={t("library.relations.editReasonFor", {
                          label,
                        })}
                        title={
                          relation.reason
                            ? t("library.relations.editReason")
                            : t("library.relations.addReason")
                        }
                        onClick={() =>
                          isEditingThis
                            ? setEditingRelationId(null)
                            : beginEditRelation(relation)
                        }
                      >
                        <Pencil className="w-3 h-3" aria-hidden="true" />
                      </Button>
                    )}
                    {canUnlink && (
                      <Button
                        unstyled
                        type="button"
                        className="relation-chip-remove"
                        disabled={
                          saving ||
                          removingId === relation.id ||
                          relation.id.startsWith("pending:")
                        }
                        aria-label={t("library.relations.removeFor", { label })}
                        title={t("library.relations.removeFor", { label })}
                        onClick={() => void unlinkRelation(relation)}
                      >
                        <X aria-hidden="true" strokeWidth={1.75} />
                      </Button>
                    )}
                  </span>
                  {isEditingThis && (
                    <div className="relation-inline-editor">
                      <Select
                        aria-label={t("library.relations.editTypeAria")}
                        value={editKind}
                        disabled={updatingId === relation.id}
                        onChange={(e) =>
                          setEditKind(e.target.value as WorkRelationKind)
                        }
                      >
                        {ALL_RELATION_KINDS.map((kind) => (
                          <option key={kind} value={kind}>
                            {relationMeta(kind).label}
                          </option>
                        ))}
                      </Select>
                      <Input
                        aria-label={t("library.relations.editReason")}
                        placeholder={t(
                          "library.relations.editReasonPlaceholder",
                        )}
                        maxLength={500}
                        value={editReason}
                        disabled={updatingId === relation.id}
                        onChange={(e) => setEditReason(e.target.value)}
                      />
                      <Button
                        type="button"
                        variant="primary"
                        size="xs"
                        disabled={updatingId === relation.id}
                        onClick={() => void saveRelationEdit(relation.id)}
                      >
                        {updatingId === relation.id
                          ? t("library.common.saving")
                          : t("library.common.save")}
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        disabled={updatingId === relation.id}
                        onClick={() => setEditingRelationId(null)}
                      >
                        {t("library.common.cancel")}
                      </Button>
                    </div>
                  )}
                </div>
              );
            }

            return (
              <div key={peerId} className="relation-group-card">
                <div className="relation-group-header">
                  <Button
                    unstyled
                    type="button"
                    className="relation-chip-open"
                    disabled={!object || isDeleted}
                    title={fullTitle}
                    onClick={() => onOpen(peerId)}
                  >
                    <span>{label}</span>
                    <span className="relation-group-count">{items.length}</span>
                    {otherProject && (
                      <span className="relation-chip-project">
                        {otherProject}
                      </span>
                    )}
                  </Button>
                </div>
                <div className="relation-group-reasons">
                  {items.map(({ relation, outgoing }) => {
                    const meta = relationMeta(relation.type);
                    const dirLabel = relationDirectionLabel(
                      relation.type,
                      outgoing,
                    );
                    const isEditingThis = editingRelationId === relation.id;
                    return (
                      <div key={relation.id} className="relation-reason-item">
                        <div className="relation-reason-row">
                          <span
                            className="relation-kind-pill"
                            data-kind={relation.type}
                          >
                            {outgoing ? "→" : "←"} {dirLabel}
                          </span>
                          <span
                            className={`relation-reason-text${relation.reason ? "" : " is-empty"}`}
                          >
                            {relation.reason ?? ""}
                          </span>
                          <div className="relation-reason-actions">
                            {canUpdate &&
                              !relation.id.startsWith("pending:") && (
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="icon-xs"
                                  disabled={
                                    saving || updatingId === relation.id
                                  }
                                  aria-label={t(
                                    "library.relations.editReasonFor",
                                    { label: relation.reason || meta.label },
                                  )}
                                  title={t("library.relations.editReason")}
                                  onClick={() =>
                                    isEditingThis
                                      ? setEditingRelationId(null)
                                      : beginEditRelation(relation)
                                  }
                                >
                                  <Pencil className="w-3 h-3" aria-hidden="true" />
                                </Button>
                              )}
                            {canUnlink && (
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon-xs"
                                disabled={
                                  saving ||
                                  removingId === relation.id ||
                                  relation.id.startsWith("pending:")
                                }
                                aria-label={t("library.relations.removePair", {
                                  label,
                                  kind: meta.label,
                                })}
                                title={t("library.relations.removeThis")}
                                onClick={() => void unlinkRelation(relation)}
                              >
                                <X className="w-3 h-3" aria-hidden="true" />
                              </Button>
                            )}
                          </div>
                        </div>
                        {isEditingThis && (
                          <div className="relation-inline-editor">
                            <Select
                              aria-label={t("library.relations.editTypeAria")}
                              value={editKind}
                              disabled={updatingId === relation.id}
                              onChange={(e) =>
                                setEditKind(e.target.value as WorkRelationKind)
                              }
                            >
                              {ALL_RELATION_KINDS.map((kind) => (
                                <option key={kind} value={kind}>
                                  {relationMeta(kind).label}
                                </option>
                              ))}
                            </Select>
                            <Input
                              aria-label={t("library.relations.editReason")}
                              placeholder={t(
                                "library.relations.editReasonPlaceholder",
                              )}
                              maxLength={500}
                              value={editReason}
                              disabled={updatingId === relation.id}
                              onChange={(e) => setEditReason(e.target.value)}
                            />
                            <Button
                              type="button"
                              variant="primary"
                              size="xs"
                              disabled={updatingId === relation.id}
                              onClick={() => void saveRelationEdit(relation.id)}
                            >
                              {updatingId === relation.id
                                ? t("library.common.saving")
                                : t("library.common.save")}
                            </Button>
                            <Button
                              type="button"
                              variant="ghost"
                              size="xs"
                              disabled={updatingId === relation.id}
                              onClick={() => setEditingRelationId(null)}
                            >
                              {t("library.common.cancel")}
                            </Button>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      )}
      {editing && (
        <form
          className="relation-form"
          onSubmit={(event) => {
            event.preventDefault();
            void linkTarget(target);
          }}
        >
          <CollectionSearch
            autoFocus
            type="search"
            className="w-full"
            label={t("library.relations.searchLabel")}
            clearLabel={t("library.relations.searchClear")}
            placeholder={t("library.relations.searchPlaceholder")}
            value={query}
            onKeyDown={(event) => {
              if (
                event.key === "Enter" &&
                query.trim() &&
                candidates.length === 1
              ) {
                event.preventDefault();
                void linkTarget(candidates[0]!.id);
              }
            }}
            onChange={(value) => {
              setQuery(value);
              setTarget("");
            }}
          />
          <div className="relation-meta-fields">
            <Select
              aria-label={t("library.relations.typeAria")}
              value={relationKind}
              disabled={saving}
              onChange={(e) =>
                setRelationKind(e.target.value as WorkRelationKind)
              }
            >
              {ALL_RELATION_KINDS.map((kind) => (
                <option key={kind} value={kind}>
                  {relationMeta(kind).label}
                </option>
              ))}
            </Select>
            <Input
              aria-label={t("library.relations.reasonAria")}
              placeholder={t("library.common.optionalNotePlaceholder")}
              maxLength={500}
              value={relationReason}
              disabled={saving}
              onChange={(e) => setRelationReason(e.target.value)}
            />
          </div>
          {candidates.length > 0 && (
            <div className="relation-suggestions-wrap">
              <div className="relation-suggestions-header">
                {query.trim()
                  ? t("library.relations.matchingResults")
                  : t("library.relations.recentObjects")}
              </div>
              <div
                className="relation-suggestions"
                role="list"
                aria-label={
                  query.trim()
                    ? t("library.relations.quickMatchAria")
                    : t("library.relations.recentObjects")
                }
              >
                {candidates.slice(0, 10).map((a) => {
                  const otherProject = projectLabelFor(a.projectId);
                  const alreadyLinked = relatedIds.has(a.id);
                  return (
                    <Button
                      unstyled
                      key={a.id}
                      type="button"
                      disabled={saving}
                      title={
                        otherProject
                          ? `${a.title} · ${otherProject}`
                          : a.title
                      }
                      aria-label={t("library.relations.quickLinkAria", {
                        title: a.title,
                      })}
                      onClick={() => void linkTarget(a.id)}
                    >
                      <Plus />
                      <span>{a.title}</span>
                      {alreadyLinked && (
                        <small className="relation-suggestions-project">
                          {t("library.relations.alreadyLinked")}
                        </small>
                      )}
                      {otherProject && (
                        <small className="relation-suggestions-project">
                          {otherProject}
                        </small>
                      )}
                    </Button>
                  );
                })}
              </div>
            </div>
          )}
          <Select
            aria-label={t("library.relations.targetAria")}
            value={target}
            disabled={saving}
            onChange={(e) => setTarget(e.target.value)}
          >
            <option value="">{t("library.relations.targetPlaceholder")}</option>
            {candidates.map((a) => {
              const otherProject = projectLabelFor(a.projectId);
              const alreadyLinked = relatedIds.has(a.id);
              const tags = [
                otherProject,
                alreadyLinked ? t("library.relations.alreadyLinked") : undefined,
              ].filter(Boolean);
              return (
                <option key={a.id} value={a.id}>
                  {tags.length
                    ? t("library.common.inParens", {
                        title: a.title,
                        extra: tags.join(" · "),
                      })
                    : a.title}
                </option>
              );
            })}
          </Select>
          <Button variant="primary" size="sm" type="submit" disabled={!target || saving}>
            {saving
              ? t("library.relations.linking")
              : t("library.relations.addLink")}
          </Button>
          {directory.nextCursor && (
            <Button
              variant="secondary"
              size="sm"
              disabled={directory.busy}
              onClick={() => void directory.loadMore()}
            >
              {directory.busy
                ? t("library.common.loading")
                : t("library.common.loadMore")}
            </Button>
          )}
          {!directory.busy && !directory.error && !candidates.length && (
            <small>{t("library.relations.noMatch")}</small>
          )}
          {directory.error && (
            <small role="alert">
              {directory.error}{" "}
              <Button variant="secondary" size="xs" onClick={directory.retry}>
                {t("library.common.retry")}
              </Button>
            </small>
          )}
          {submitError && <small role="alert">{submitError}</small>}
        </form>
      )}
      {visibleError && (
        <p role="alert">
          {visibleError}{" "}
          <Button variant="secondary" size="xs" onClick={() => setRelationRetry((n) => n + 1)}>
            {t("library.common.retry")}
          </Button>
        </p>
      )}
      {resolved.scope === lookupScope && resolved.error && (
        <p role="alert">
          {resolved.error}{" "}
          <Button variant="secondary" size="xs" onClick={() => setLookupRetry((n) => n + 1)}>
            {t("library.common.retry")}
          </Button>
        </p>
      )}
    </section>
  );
}
