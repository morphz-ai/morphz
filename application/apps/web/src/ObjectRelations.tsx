import { useEffect, useState } from "react";
import { Link2, Plus, X } from "lucide-react";
import type { Artifact, Workspace } from "../../../packages/core/src/model.js";
import type { WorkspaceClient } from "./client.js";
import type {
  PlatformContent,
  PlatformWorkRelation,
} from "./platform-client.js";
import { useContentDirectory } from "./useContentDirectory.js";
import { Button, Input, Select } from "./components/ui/index.js";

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
  const [editing, setEditing] = useState(false);
  const [target, setTarget] = useState("");
  const [saving, setSaving] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [submitError, setSubmitError] = useState("");
  const [relations, setRelations] = useState<PlatformWorkRelation[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadedScope, setLoadedScope] = useState("");
  const [relationRetry, setRelationRetry] = useState(0);
  const [lookupRetry, setLookupRetry] = useState(0);
  const scope = `${client.boot?.csrfToken ?? ""}:${artifact.id}`;
  const [query, setQuery] = useState("");
  const directory = useContentDirectory(
    client,
    {
      projectId: artifact.projectId,
      availability: "available",
      query,
      sort: "updated",
    },
    editing,
  );
  useEffect(() => {
    const abort = new AbortController();
    setLoading(true);
    void client.workRelationsFor(artifact.id, abort.signal).then(
      (value) => {
        if (!abort.signal.aborted) {
          setRelations(value);
          setLoadError("");
          setLoadedScope(scope);
          setLoading(false);
        }
      },
      (cause) => {
        if (!abort.signal.aborted) {
          setLoadError(
            cause instanceof Error ? cause.message : "关联读取失败。",
          );
          setLoadedScope(scope);
          setLoading(false);
        }
      },
    );
    return () => abort.abort();
  }, [scope, relationRetry]);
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
    if (!lookupIds.length) {
      setResolved({ scope: lookupScope, entries: new Map(), error: "" });
      return;
    }
    const abort = new AbortController();
    void (async () => {
      const entries = new Map<string, PlatformContent>();
      try {
        for (let index = 0; index < lookupIds.length; index += 50) {
          const chunk = lookupIds.slice(index, index + 50);
          const page = await client.listContentPage(
            { contentIds: chunk, limit: chunk.length },
            abort.signal,
          );
          if (abort.signal.aborted) return;
          for (const entry of page.items) entries.set(entry.id, entry);
        }
        if (!abort.signal.aborted)
          setResolved({ scope: lookupScope, entries, error: "" });
      } catch (cause) {
        if (!abort.signal.aborted)
          setResolved({
            scope: lookupScope,
            entries,
            error:
              cause instanceof Error ? cause.message : "关联标题暂不可用。",
          });
      }
    })();
    return () => {
      abort.abort();
    };
  }, [lookupScope]);
  const related = visibleRelations.flatMap((relation) => {
    const id =
      relation.fromId === artifact.id
        ? relation.toId
        : relation.toId === artifact.id
          ? relation.fromId
          : null;
    const object =
      state.artifacts.find(
        (entry) => entry.id === id && entry.content.kind === "task",
      ) ??
      (resolved.scope === lookupScope ? resolved.entries.get(id ?? "") : null);
    return id ? [{ relation, id, object }] : [];
  });
  const search = query.trim().toLocaleLowerCase();
  const candidates = [
    ...state.artifacts.filter(
      (entry) =>
        entry.content.kind === "task" &&
        entry.title.toLocaleLowerCase().includes(search),
    ),
    ...directory.items,
  ].filter(
    (a) =>
      a.projectId === artifact.projectId &&
      a.id !== artifact.id &&
      !relatedIds.has(a.id),
  );
  const canAdd = artifact.content.kind !== "task";
  async function linkTarget(targetId: string) {
    if (!targetId || saving) return;
    const optimisticRelation: PlatformWorkRelation = {
      id: `pending:${targetId}`,
      fromId: artifact.id,
      toId: targetId,
      type: "references",
    };
    const previousRelations = relations;
    setTarget(targetId);
    setSaving(true);
    setSubmitError("");
    setRelations([...previousRelations, optimisticRelation]);
    setEditing(false);
    try {
      await client.execute({
        type: "link-artifacts",
        fromId: artifact.id,
        toId: targetId,
        relation: "references",
      });
      setRelations(await client.workRelationsFor(artifact.id));
      setTarget("");
      setQuery("");
    } catch (cause) {
      setRelations(previousRelations);
      setEditing(true);
      setSubmitError(
        cause instanceof Error ? cause.message : "关联未保存，请重试。",
      );
    } finally {
      setSaving(false);
    }
  }
  if (!related.length && !canAdd && !visibleLoading && !visibleError)
    return null;
  return (
    <section
      className={`relations object-relations ${canAdd ? "" : "task-relations"}`}
      aria-label="关联对象"
    >
      <div className="relation-heading">
        <span>
          <Link2 />
          关联{related.length ? ` · ${related.length}` : "对象"}
        </span>
        {canAdd && (
          <Button
            variant="secondary"
            size="sm"
            aria-label={editing ? "收起关联工具" : "关联其他对象"}
            aria-expanded={editing}
            onClick={() => {
              setSubmitError("");
              setEditing(!editing);
            }}
          >
            {editing ? <X /> : <Plus />}
            {editing ? "收起" : "添加"}
          </Button>
        )}
      </div>
      {related.length > 0 && (
        <div className="relation-list">
          {related.map(({ relation, id, object }) => (
            <Button
              unstyled
              key={relation.id}
              disabled={!object}
              onClick={() => onOpen(id)}
            >
              {object?.title ?? "对象暂不可用"}
            </Button>
          ))}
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
          <Input
            autoFocus
            type="search"
            aria-label="查找关联对象"
            placeholder="按标题查找同项目对象"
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
            onChange={(event) => {
              setQuery(event.target.value);
              setTarget("");
            }}
          />
          {query.trim() && candidates.length > 0 && (
            <div
              className="relation-suggestions"
              role="list"
              aria-label="快速关联匹配"
            >
              {candidates.slice(0, 6).map((a) => (
                <Button
                  unstyled
                  key={a.id}
                  type="button"
                  disabled={saving}
                  aria-label={`立即关联：${a.title}`}
                  onClick={() => void linkTarget(a.id)}
                >
                  <Plus />
                  <span>{a.title}</span>
                </Button>
              ))}
            </div>
          )}
          <Select
            aria-label="要关联的对象"
            value={target}
            disabled={saving}
            onChange={(e) => setTarget(e.target.value)}
          >
            <option value="">选择同项目的对象…</option>
            {candidates.map((a) => (
              <option key={a.id} value={a.id}>
                {a.title}
              </option>
            ))}
          </Select>
          <Button variant="primary" size="sm" type="submit" disabled={!target || saving}>
            {saving ? "正在关联…" : "添加关联"}
          </Button>
          {directory.nextCursor && (
            <Button
              variant="secondary"
              size="sm"
              disabled={directory.busy}
              onClick={() => void directory.loadMore()}
            >
              {directory.busy ? "正在加载…" : "继续加载"}
            </Button>
          )}
          {!directory.busy && !directory.error && !candidates.length && (
            <small>同项目中暂无匹配对象。</small>
          )}
          {directory.error && (
            <small role="alert">
              {directory.error}{" "}
              <Button variant="secondary" size="xs" onClick={directory.retry}>
                重试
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
            重试
          </Button>
        </p>
      )}
      {resolved.scope === lookupScope && resolved.error && (
        <p role="alert">
          {resolved.error}{" "}
          <Button variant="secondary" size="xs" onClick={() => setLookupRetry((n) => n + 1)}>
            重试
          </Button>
        </p>
      )}
    </section>
  );
}
