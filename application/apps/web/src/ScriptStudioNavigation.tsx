import { CollectionSearch } from "./CollectionSearch.js";
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  BookOpen,
  ChevronRight,
  Clapperboard,
  FilePlus2,
  FileText,
  LayoutDashboard,
  Plus,
  Users,
} from "lucide-react";
import { type ScriptItem } from "../../../packages/core/src/script-studio.js";
import type { ScriptDirectoryItem } from "../../../packages/core/src/script-editor.js";
import { scopedStorage } from "./client.js";
import { ComposerOptions } from "./ComposerOptions.js";
import { Button } from "./components/ui/index.js";
import { t, useLocale } from "./i18n/index.js";

export function getScriptCreateLabels(): Record<ScriptItem["kind"], string> {
  return {
    outline: t("script.create.outline"),
    episode: t("script.create.episode"),
    scene: t("script.create.scene"),
    character: t("script.create.character"),
    setting: t("script.create.setting"),
    source: t("script.create.source"),
  };
}
function getKindLabels(): Record<ScriptItem["kind"], string> {
  return {
    outline: t("script.kind.outline"),
    episode: t("script.kind.episode"),
    scene: t("script.kind.scene"),
    setting: t("script.kind.setting"),
    character: t("script.kind.character"),
    source: t("script.kind.source"),
  };
}
function getStatusLabels() {
  return {
    draft: t("script.status.draft"),
    "in-review": t("script.status.inReview"),
    approved: t("script.status.approved"),
    locked: t("script.status.locked"),
  };
}
const createKinds: ScriptItem["kind"][] = [
  "episode",
  "scene",
  "outline",
  "character",
  "setting",
  "source",
];
/** A view projection only: original IDs, kinds, order and parent links stay intact. */
export function scriptDirectory(items: ScriptDirectoryItem[]) {
  const sorted = [...items].sort(
    (a, b) => a.order - b.order || a.id.localeCompare(b.id),
  );
  const episodes = sorted.filter((item) => item.kind === "episode");
  const episodeIds = new Set(episodes.map((item) => item.id));
  const scenes = new Map<string, ScriptDirectoryItem[]>();
  const unassigned: ScriptDirectoryItem[] = [];
  for (const item of sorted.filter((item) => item.kind === "scene")) {
    const parent = item.parentId;
    if (!parent || !episodeIds.has(parent)) unassigned.push(item);
    else scenes.set(parent, [...(scenes.get(parent) ?? []), item]);
  }
  return {
    outlines: sorted.filter((item) => item.kind === "outline"),
    episodes,
    scenes,
    unassigned,
    people: sorted.filter(
      (item) => item.kind === "setting" || item.kind === "character",
    ),
    sources: sorted.filter((item) => item.kind === "source"),
  };
}

export function ScriptStudioNavigation({
  items,
  itemId,
  storageScope,
  locationKey,
  directoryId,
  open,
  compact,
  onClose,
  canWrite,
  onChoose,
  onCreate,
  onNotice,
}: {
  items: ScriptDirectoryItem[];
  itemId: string;
  storageScope: string;
  locationKey: string;
  directoryId: string;
  open: boolean;
  compact: boolean;
  onClose: () => void;
  canWrite: boolean;
  onChoose: (id?: string) => void;
  onCreate: (kind: ScriptItem["kind"], parentId?: string) => void;
  onNotice: (message: string) => void;
}) {
  useLocale();
  const scriptCreateLabels = getScriptCreateLabels();
  const kindLabels = getKindLabels();
  const statuses = getStatusLabels();
  const directory = useMemo(() => scriptDirectory(items), [items]);
  const episodeTitles = useMemo(
    () =>
      new Map(directory.episodes.map((episode) => [episode.id, episode.title])),
    [directory],
  );
  const [query, setQuery] = useState("");
  const term = query.trim().toLocaleLowerCase();
  const results = term
    ? items.filter((item) => item.title.toLocaleLowerCase().includes(term))
    : null;
  useEffect(() => setQuery(""), [locationKey]);
  const storage = scopedStorage(storageScope);
  const id = useId();
  const nav = useRef<HTMLElement>(null);
  const wasOpen = useRef(open);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>(() =>
    storage.readLocal(locationKey, { people: true, sources: true }),
  );
  const selected = items.find((item) => item.id === itemId);
  const selectedGroup =
    selected?.kind === "outline"
      ? "outlines"
      : selected?.kind === "episode" || selected?.kind === "scene"
        ? "episodes"
        : selected?.kind === "source"
          ? "sources"
          : "people";
  const selectedParent = selected ? selected.parentId : null;
  const choose = (id?: string) => {
    if (term && !compact)
      nav.current?.querySelector("input")?.focus({ preventScroll: true });
    setQuery("");
    onChoose(id);
    if (compact) onClose();
  };
  useEffect(() => {
    const opening = open && !wasOpen.current;
    wasOpen.current = open;
    if (!opening) return;
    // A hidden application's ResizeObserver also closes/reopens its directory.
    // Only the focused directory trigger lends focus to an explicit opening;
    // activation or responsive layout must not steal a newer composer/editor focus.
    if (document.activeElement?.getAttribute("aria-controls") !== directoryId)
      return;
    const current = nav.current?.querySelector<HTMLButtonElement>(
      '[aria-current="true"]',
    );
    const target = current?.getClientRects().length
      ? current
      : nav.current?.querySelector<HTMLButtonElement>(".script-overview-link");
    target?.focus();
  }, [open, directoryId]);
  useEffect(() => {
    if (!itemId) return;
    // A newly selected/created or reparented item must be reachable. Manual
    // folding after selection is still allowed and never changes the editor.
    setCollapsed((previous) => ({
      ...previous,
      [selectedGroup]: false,
      ...(selectedParent ? { [selectedParent]: false } : {}),
    }));
  }, [itemId, selectedGroup, selectedParent]);
  useEffect(() => {
    try {
      storage.writeLocal(locationKey, collapsed);
    } catch {
      onNotice(t("script.nav.collapseSaveError"));
    }
  }, [collapsed, locationKey]);
  useEffect(() => {
    nav.current
      ?.querySelector('[aria-current="true"]')
      ?.scrollIntoView({ block: "nearest" });
  }, [itemId]);
  const toggle = (key: string) =>
    setCollapsed((previous) => ({ ...previous, [key]: !previous[key] }));
  const add = (kind: ScriptItem["kind"], parentId?: string) => (
    <Button
      unstyled
      type="button"
      className="icon-button script-nav-add"
      aria-label={scriptCreateLabels[kind]}
      title={scriptCreateLabels[kind]}
      disabled={!canWrite}
      onClick={() => onCreate(kind, parentId)}
    >
      <Plus />
    </Button>
  );
  const row = (item: ScriptDirectoryItem, mixed = false) => {
    const title = item.title;
    return (
      <Button
        unstyled
        type="button"
        className="script-tree-row"
        aria-current={item.id === itemId ? "true" : undefined}
        title={title}
        onClick={() => choose(item.id)}
      >
        <span>{title}</span>
        {(mixed || item.status !== "draft") && (
          <small>
            {mixed
              ? item.kind === "character"
                ? t("script.nav.roleCharacter")
                : t("script.nav.roleSetting")
              : ""}
            {mixed && item.status !== "draft" ? " · " : ""}
            {item.status !== "draft" ? statuses[item.status] : null}
          </small>
        )}
      </Button>
    );
  };
  const group = (
    key: string,
    label: string,
    icon: ReactNode,
    count: number,
    actions: ReactNode,
    children: ReactNode,
  ) => (
    <section className="script-nav-group" data-script-group={key}>
      <div
        className="script-nav-heading"
        data-contains-current={
          (!!selected && selectedGroup === key) || undefined
        }
      >
        <Button
          unstyled
          type="button"
          className="script-nav-disclosure"
          aria-label={label}
          aria-expanded={!collapsed[key]}
          aria-controls={`${id}-${key}`}
          onClick={() => toggle(key)}
        >
          <ChevronRight className="script-chevron" />
          {icon}
          <span>{label}</span>
          <small aria-hidden="true">{count || ""}</small>
        </Button>
        {actions}
      </div>
      <div
        id={`${id}-${key}`}
        hidden={!!collapsed[key]}
        className="script-nav-children"
      >
        {children}
      </div>
    </section>
  );
  return (
    <div className="script-directory" hidden={!open}>
      <nav
        id={directoryId}
        ref={nav}
        className="script-outline"
        aria-label={t("script.nav.outlineAria")}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (
            event.key === "Escape" &&
            !event.defaultPrevented &&
            !(event.target as HTMLElement).closest("[popover]")
          ) {
            event.preventDefault();
            event.stopPropagation();
            onClose();
            return;
          }
          if (
            !["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key) ||
            (event.target as HTMLElement).closest("[popover]")
          )
            return;
          const buttons = [
            ...event.currentTarget.querySelectorAll<HTMLButtonElement>(
              "button:not(:disabled)",
            ),
          ].filter(
            (button) =>
              button.getClientRects().length > 0 &&
              !button.closest("[popover]"),
          );
          const current = buttons.indexOf(
            document.activeElement as HTMLButtonElement,
          );
          if (current < 0) return;
          event.preventDefault();
          const next =
            event.key === "Home"
              ? 0
              : event.key === "End"
                ? buttons.length - 1
                : Math.max(
                    0,
                    Math.min(
                      buttons.length - 1,
                      current + (event.key === "ArrowDown" ? 1 : -1),
                    ),
                  );
          buttons[next]?.focus();
        }}
      >
        <div className="script-outline-actions">
          <span>{t("script.nav.heading")}</span>
          <ComposerOptions
            label={t("script.nav.addContent")}
            menuLabel={t("script.nav.addContentMenu")}
            triggerIcon={<FilePlus2 />}
            triggerClassName="icon-button"
            below
            options={createKinds.map((kind) => ({
              label: scriptCreateLabels[kind],
              icon: <FileText />,
              disabled:
                !canWrite || (kind === "scene" && !directory.episodes.length),
              onSelect: () =>
                onCreate(
                  kind,
                  kind === "scene"
                    ? selected?.kind === "episode"
                      ? selected.id
                      : (selectedParent ?? undefined)
                    : undefined,
                ),
            }))}
          />
        </div>
        {(items.length > 1 || query) && (
          <CollectionSearch
            label={t("script.nav.searchLabel")}
            placeholder={t("script.nav.searchPlaceholder")}
            clearLabel={t("script.nav.clearSearch")}
            value={query}
            onChange={setQuery}
          />
        )}
        {results ? (
          <div className="script-nav-matches">
            <p role="status" className="script-nav-empty">
              {results.length
                ? t("script.nav.matchCount", { count: results.length })
                : t("script.nav.noMatches")}
            </p>
            {results.map((item) => (
              <div key={item.id}>
                <small>
                  {kindLabels[item.kind]}
                  {item.kind === "scene" &&
                    item.parentId &&
                    ` · ${episodeTitles.get(item.parentId) ?? t("script.nav.unassigned")}`}
                </small>
                {row(item)}
              </div>
            ))}
          </div>
        ) : (
          <>
            <Button
              unstyled
              type="button"
              className="script-tree-row script-overview-link"
              aria-current={!selected ? "true" : undefined}
              onClick={() => choose()}
            >
              <LayoutDashboard />
              <span>{t("script.nav.overview")}</span>
            </Button>
            {group(
              "outlines",
              t("script.nav.groupOutlines"),
              <FileText />,
              directory.outlines.length,
              add("outline"),
              directory.outlines.length ? (
                directory.outlines.map((item) => (
                  <div key={item.id}>{row(item)}</div>
                ))
              ) : (
                <p className="script-nav-empty">
                  {t("script.nav.emptyOutlines")}
                </p>
              ),
            )}
            {group(
              "episodes",
              t("script.nav.groupEpisodes"),
              <Clapperboard />,
              directory.episodes.length,
              add("episode"),
              <>
                {directory.episodes.map((episode) => {
                  const scenes = directory.scenes.get(episode.id) ?? [];
                  const title = episode.title;
                  return (
                    <div key={episode.id} data-script-episode={episode.id}>
                      <div
                        className="script-nav-entry"
                        data-contains-current={
                          episode.id === itemId ||
                          selectedParent === episode.id ||
                          undefined
                        }
                      >
                        <Button
                          unstyled
                          type="button"
                          className="icon-button script-episode-toggle"
                          aria-label={t("script.nav.sceneDirectoryAria")}
                          title={t("script.nav.episodeScenesToggleTitle", {
                            action: collapsed[episode.id]
                              ? t("script.nav.expand")
                              : t("script.nav.collapse"),
                            title,
                          })}
                          aria-expanded={!collapsed[episode.id]}
                          aria-controls={`${id}-${episode.id}`}
                          onClick={() => toggle(episode.id)}
                        >
                          <ChevronRight className="script-chevron" />
                        </Button>
                        {row(episode)}
                        {add("scene", episode.id)}
                      </div>
                      <div
                        id={`${id}-${episode.id}`}
                        hidden={!!collapsed[episode.id]}
                        className="script-scene-list"
                      >
                        {scenes.length ? (
                          scenes.map((scene) => (
                            <div key={scene.id}>{row(scene)}</div>
                          ))
                        ) : (
                          <p className="script-nav-empty">
                            {t("script.nav.emptyScenes")}
                          </p>
                        )}
                      </div>
                    </div>
                  );
                })}
                {!directory.episodes.length && (
                  <p className="script-nav-empty">
                    {t("script.nav.emptyEpisodes")}
                  </p>
                )}
                {directory.unassigned.length > 0 && (
                  <div className="script-unassigned">
                    <span>{t("script.nav.unassignedScenes")}</span>
                    {directory.unassigned.map((scene) => (
                      <div key={scene.id}>{row(scene)}</div>
                    ))}
                  </div>
                )}
              </>,
            )}
            {group(
              "people",
              t("script.nav.groupPeople"),
              <Users />,
              directory.people.length,
              <ComposerOptions
                label={t("script.nav.addPeopleLabel")}
                menuLabel={t("script.nav.addPeopleMenu")}
                triggerIcon={<Plus />}
                triggerClassName="icon-button script-nav-add"
                below
                options={["character", "setting"].map((kind) => ({
                  label: scriptCreateLabels[kind as ScriptItem["kind"]],
                  icon: <Users />,
                  disabled: !canWrite,
                  onSelect: () => onCreate(kind as ScriptItem["kind"]),
                }))}
              />,
              directory.people.length ? (
                directory.people.map((item) => (
                  <div key={item.id}>{row(item, true)}</div>
                ))
              ) : (
                <p className="script-nav-empty">
                  {t("script.nav.emptyPeople")}
                </p>
              ),
            )}
            {group(
              "sources",
              t("script.nav.groupSources"),
              <BookOpen />,
              directory.sources.length,
              add("source"),
              directory.sources.length ? (
                directory.sources.map((item) => (
                  <div key={item.id}>{row(item)}</div>
                ))
              ) : (
                <p className="script-nav-empty">
                  {t("script.nav.emptySources")}
                </p>
              ),
            )}
          </>
        )}
      </nav>
    </div>
  );
}
