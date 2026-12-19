import { useState } from "react";
import type { ScriptLocation } from "../../../packages/core/src/script-delivery.js";
import {
  ArrowLeft,
  ChevronRight,
  Download,
  FilePlus2,
  Folder,
  PanelLeft,
  Sparkles,
  Settings2,
  X,
} from "lucide-react";
import type { ApplicationInstance } from "../../../packages/core/src/applications.js";
import type { InProcessAppHostContext } from "../../../packages/cognitive-app-sdk/src/in-process.js";
import { spaceKind } from "../../../packages/core/src/model.js";
import {
  emptyScriptDraft,
  scriptItemKinds,
  scriptStructureIssues,
  scriptImpact,
  type ScriptGeneration,
  type ScriptItem,
} from "../../../packages/core/src/script-studio.js";
import { localizedOwnershipTitle } from "./project-option-labels.js";
import { ContentMetadata } from "./ContentMetadata.js";
import type { WorkspaceClient } from "./client.js";
import { StudioDialog } from "./features/script/StudioDialog.js";
import { ScriptItemEditor } from "./ScriptStudioEditor.js";
import type { ScriptEditorProduction } from "./script-editor-reader.js";
import type { ScriptDirectoryItem } from "../../../packages/core/src/script-editor.js";
import {
  ScriptStudioNavigation,
  getScriptCreateLabels,
} from "./ScriptStudioNavigation.js";
import { ScriptStudioLibrary } from "./ScriptStudioLibrary.js";
import { ComposerOptions, type ComposerOption } from "./ComposerOptions.js";
import {
  useScriptStudioWorkspace,
  type ScriptRun,
} from "./features/script/useScriptStudioWorkspace.js";
import {
  Button,
  Checkbox,
  DialogFooter,
  Field,
  FieldError,
  Input,
  Select,
  Textarea,
} from "./components/ui/index.js";
import { t, useLocale } from "./i18n/index.js";
import { formatDateTime } from "./i18n/format.js";

const SCRIPT_TIME_FORMAT: Intl.DateTimeFormatOptions = {
  year: "numeric",
  month: "numeric",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
};

function getScriptKindLabels(): Record<ScriptItem["kind"], string> {
  return {
    outline: t("script.kind.outline"),
    episode: t("script.kind.episode"),
    scene: t("script.kind.scene"),
    setting: t("script.kind.setting"),
    character: t("script.kind.character"),
    source: t("script.kind.source"),
  };
}

function getScriptStatusLabels() {
  return {
    draft: t("script.status.draft"),
    "in-review": t("script.status.inReview"),
    approved: t("script.status.approved"),
    locked: t("script.status.locked"),
  };
}

type Props = {
  client: WorkspaceClient;
  instance: ApplicationInstance;
  activeView: boolean;
  locationRequest?: ScriptLocation & {
    requestId: string;
    view?: "library" | "editor";
  };
  onNavigate?: (
    productionId: string,
    itemId: string,
    view: "library" | "editor",
  ) => void;
  onCompose: (
    text: string,
    generation?: ScriptGeneration,
  ) => ScriptComposeResult;
  onConceive: () => void;
  globalLibrary?: boolean;
  onOpenScript: (id: string, itemId?: string) => void;
  onLibrary: () => void;
  onNotice: (text: string) => void;
  onNativeDialog?: (open: boolean) => void;
  onAssociateProject?: (request: {
    instanceId?: string;
    resourceId: string;
    resourceKind: string;
    title: string;
    currentProjectId?: string | null;
  }) => Promise<
    | {
        status: "bound";
        projectId: string;
        projectTitle: string;
        linkId: string;
      }
    | { status: "unbound" }
    | { status: "cancelled" }
  >;
  sdkContext?: InProcessAppHostContext;
};
export type ScriptComposeResult = { ok: true } | { ok: false; error: string };
export type { ScriptRun } from "./features/script/useScriptStudioWorkspace.js";
export { StudioDialog } from "./features/script/StudioDialog.js";
export { scriptStatusLabels } from "../../../packages/core/src/script-studio-presentation.js";

export function ScriptStudio({
  client,
  instance,
  activeView,
  locationRequest,
  onNavigate,
  onCompose,
  onConceive,
  globalLibrary = false,
  onOpenScript,
  onLibrary,
  onNotice,
  onNativeDialog,
  onAssociateProject,
}: Props) {
  useLocale();
  const scriptKindLabels = getScriptKindLabels();
  const scriptStatusLabels = getScriptStatusLabels();
  const [associatedProject, setAssociatedProject] = useState<{
    productionId: string;
    projectId: string;
    projectTitle: string;
  } | null>(null);
  const {
    boot,
    space,
    productionId,
    itemId,
    query,
    organizing,
    dialog,
    createDefaults,
    error,
    busy,
    saving,
    exportStatus,
    directoryId,
    compactDirectory,
    directoryOpen,
    historyOpen,
    exportSelection,
    editorRead,
    production,
    issuesOpen,
    reviewRead,
    issues,
    exportRead,
    item,
    sorted,
    library,
    canWrite,
    executionIssue,
    deliveryTarget,
    studio,
    directoryTrigger,
    exportTrigger,
    exportHistory,
    choose,
    showLibrary,
    closeDirectory,
    openCreate,
    run,
    restoreEditorFocus,
    download,
    toggleDirectory,
    openOrganization,
    openProductionDialog,
    openSettingsDialog,
    beginExport,
    showExportHistory,
    closeExportStatus,
    libraryReady,
    openLibraryProduction,
    issuesToggle,
    historyToggle,
    closeOrganization,
    organizationSaved,
    closeDialog,
    submitProduction,
    itemCreated,
    closeExportSelection,
    submitExport,
    queryChanged,
  } = useScriptStudioWorkspace({
    client,
    instance,
    activeView,
    locationRequest,
    onNavigate,
    globalLibrary,
    onOpenScript,
    onLibrary,
    onNotice,
    onNativeDialog,
  });
  const [toolbarTarget, setToolbarTarget] = useState<HTMLDivElement | null>(
    null,
  );
  const studioOptions: ComposerOption[] = [
    {
      label: t("script.studio.settings"),
      icon: <Settings2 />,
      onSelect: openSettingsDialog,
      disabled: !canWrite,
    },
    {
      label: t("script.studio.setProject"),
      text: localizedOwnershipTitle(space),
      icon: <Folder />,
      onSelect: openOrganization,
      disabled: !canWrite,
    },
    {
      label: t("script.studio.conceive"),
      icon: <Sparkles />,
      onSelect: onConceive,
      disabled: !canWrite,
    },
    {
      label: t("script.studio.createManual"),
      icon: <FilePlus2 />,
      onSelect: openProductionDialog,
      disabled: !canWrite,
    },
  ];
  return (
    <section
      ref={studio}
      className="script-studio"
      aria-label={t("script.studio.workspaceAria")}
      aria-busy={busy}
    >
      <header className="script-toolbar" data-library={library || undefined}>
        {!library && (
          <Button
            unstyled
            ref={directoryTrigger}
            type="button"
            className="script-directory-toggle"
            aria-label={t("script.studio.directoryToggleAria")}
            aria-expanded={directoryOpen}
            aria-controls={directoryId}
            title={t("script.studio.directoryToggleTitle", {
              action: directoryOpen
                ? t("script.nav.collapse")
                : t("script.nav.expand"),
              target: item ? item.title : t("script.nav.overview"),
            })}
            onClick={toggleDirectory}
          >
            <PanelLeft />
          </Button>
        )}
        {!library && (
          <Button
            unstyled
            type="button"
            className="icon-button script-library-back"
            aria-label={t("script.studio.allScripts")}
            title={t("script.studio.allScripts")}
            onClick={showLibrary}
            disabled={!activeView || busy || saving}
          >
            <ArrowLeft />
          </Button>
        )}
        <div className="script-location">
          {!library && production && item ? (
            <h2>
              <Button
                unstyled
                type="button"
                className="script-title-link"
                aria-label={t("script.studio.currentScript")}
                title={t("script.studio.ownerProjectTitle", {
                  title: production.title,
                  project: localizedOwnershipTitle(space),
                })}
                onClick={() => choose(production.id)}
              >
                {production.title}
              </Button>
            </h2>
          ) : (
            <h2
              aria-label={
                library
                  ? t("script.studio.scriptList")
                  : t("script.studio.currentScript")
              }
              title={
                library
                  ? t("script.studio.scripts")
                  : t("script.studio.ownerProjectTitle", {
                      title: production?.title ?? "",
                      project: localizedOwnershipTitle(space),
                    })
              }
              tabIndex={-1}
              data-script-focus-anchor={!item || library || undefined}
            >
              {library ? t("script.studio.scripts") : production?.title}
            </h2>
          )}
          {!library && item && (
            <span
              className="script-item-location"
              title={`${scriptKindLabels[item.kind]} · ${item.title}`}
            >
              <ChevronRight aria-hidden="true" />
              <span>{item.title}</span>
            </span>
          )}
          {library ? (
            <span
              className="script-project"
              title={
                library && globalLibrary
                  ? t("script.studio.allScripts")
                  : t("script.studio.ownerProjectOnly", {
                      project: localizedOwnershipTitle(space),
                    })
              }
            >
              <Folder />
              <span>
                {library && globalLibrary
                  ? t("script.studio.allScripts")
                  : localizedOwnershipTitle(space)}
              </span>
            </span>
          ) : null}
        </div>
        {library ? (
          <>
            <Button
              variant="primary"
              size="sm"
              type="button"
              onClick={onConceive}
              disabled={!canWrite}
            >
              {t("script.studio.conceive")}
            </Button>
            <Button
              variant="secondary"
              size="sm"
              type="button"
              title={t("script.studio.createManual")}
              aria-label={t("script.studio.createManual")}
              onClick={openProductionDialog}
              disabled={!canWrite}
            >
              <FilePlus2 />
              {library && <span>{t("script.studio.createManual")}</span>}
            </Button>
          </>
        ) : item ? (
          <div className="script-item-controls" ref={setToolbarTarget} />
        ) : production ? (
          <ComposerOptions
            label={t("script.studio.options")}
            menuLabel={t("script.studio.optionsMenu")}
            below
            options={studioOptions}
          />
        ) : null}
        {!library && production && onAssociateProject && (
          <Button
            variant="secondary"
            size="sm"
            type="button"
            aria-label={t("script.studio.associateProject")}
            title={t("script.studio.associateProjectTitle")}
            onClick={() => {
              const current =
                associatedProject?.productionId === production.id
                  ? associatedProject.projectId
                  : spaceKind(space) === "project" &&
                      production.projectId === space.id
                    ? production.projectId
                    : null;
              void onAssociateProject({
                resourceId: production.id,
                resourceKind: "script",
                title: production.title,
                currentProjectId: current,
              }).then((result) => {
                if (result.status === "bound") {
                  setAssociatedProject({
                    productionId: production.id,
                    projectId: result.projectId,
                    projectTitle: result.projectTitle,
                  });
                  onNotice(
                    t("script.studio.associatedNotice", {
                      title: result.projectTitle,
                    }),
                  );
                } else if (result.status === "unbound") {
                  setAssociatedProject(null);
                  onNotice(t("script.studio.unassociatedNotice"));
                }
              });
            }}
          >
            <Folder className="w-3.5 h-3.5" aria-hidden="true" />
            <span>
              {associatedProject?.productionId === production.id
                ? t("script.studio.associatedProject", {
                    title: associatedProject.projectTitle,
                  })
                : t("script.studio.associateProject")}
            </span>
          </Button>
        )}
        {!library && production && (
          <Button
            unstyled
            ref={exportTrigger}
            type="button"
            className="icon-button"
            aria-label={t("script.studio.exportWord")}
            title={t("script.studio.exportWord")}
            disabled={!canWrite}
            onClick={beginExport}
          >
            <Download />
          </Button>
        )}
      </header>
      {!library &&
        exportStatus?.productionId === production?.id &&
        exportStatus && (
          <div className="script-export-status" role="status">
            <span>{exportStatus.message}</span>
            <Button
              variant="link"
              size="sm"
              type="button"
              className="text-button"
              onClick={showExportHistory}
            >
              {t("script.studio.viewExportHistory")}
            </Button>
            <Button
              unstyled
              type="button"
              className="icon-button"
              aria-label={t("script.studio.closeExportNotice")}
              title={t("script.studio.closeExportNotice")}
              onClick={closeExportStatus}
            >
              <X />
            </Button>
          </div>
        )}
      {executionIssue && (
        <p className="script-warning" role="status">
          {t("script.studio.manualEditUnaffected", { issue: executionIssue })}
        </p>
      )}
      {(error ||
        (issuesOpen && reviewRead.error) ||
        (historyOpen && exportRead.error)) && (
        <p className="script-error" role="alert">
          {error ||
            (issuesOpen && reviewRead.error) ||
            (historyOpen && exportRead.error)}
        </p>
      )}
      {library ? (
        <ScriptStudioLibrary
          client={client}
          activeView={activeView}
          projectId={instance.workspaceId}
          projects={boot.workspace.projects}
          global={globalLibrary}
          lastOpenedId={productionId}
          query={query}
          onQuery={queryChanged}
          onReady={libraryReady}
          disabled={!activeView || busy || saving}
          onOpen={openLibraryProduction}
        />
      ) : !production ? (
        <p className="script-hint" role={editorRead.error ? "alert" : "status"}>
          {editorRead.error || t("script.studio.opening")}
        </p>
      ) : (
        <div
          className="script-layout"
          data-directory-open={directoryOpen}
          data-compact={compactDirectory}
        >
          <ScriptStudioNavigation
            key={`${boot.centerId}:${boot.principalId}:${instance.id}:${production.id}`}
            items={production.items}
            itemId={itemId}
            storageScope={`${boot.centerId}:${boot.principalId}`}
            locationKey={`script-directory:${instance.id}:${production.id}`}
            directoryId={directoryId}
            open={directoryOpen}
            compact={compactDirectory}
            onClose={closeDirectory}
            canWrite={canWrite}
            onChoose={(id) => choose(production.id, id)}
            onCreate={openCreate}
            onNotice={onNotice}
          />
          <div className="script-main">
            {item ? (
              <ScriptItemEditor
                key={`${boot.centerId}:${boot.principalId}:${production.id}:${item.id}`}
                client={client}
                activeView={activeView}
                production={production}
                item={item}
                deliveryTarget={
                  deliveryTarget?.itemId === item.id
                    ? deliveryTarget
                    : undefined
                }
                run={run}
                canWrite={canWrite}
                onCompose={onCompose}
                onReady={restoreEditorFocus}
                toolbarTarget={toolbarTarget}
                studioOptions={studioOptions}
              />
            ) : (
              <div className="script-overview">
                <section
                  className="script-writing-start"
                  aria-label={t("script.studio.writingStartAria")}
                >
                  <header>
                    <h2>
                      {production.items.some(
                        (value) =>
                          value.kind === "episode" || value.kind === "outline",
                      )
                        ? t("script.studio.continueWriting")
                        : t("script.studio.startWriting")}
                    </h2>
                    <Button
                      variant="secondary"
                      size="sm"
                      type="button"
                      disabled={!canWrite}
                      onClick={() => openCreate("episode")}
                    >
                      {t("script.create.episode")}
                    </Button>
                  </header>
                  {sorted.some(
                    (value) =>
                      value.kind === "episode" || value.kind === "outline",
                  ) ? (
                    <div className="script-writing-list">
                      {sorted
                        .filter(
                          (value) =>
                            value.kind === "outline" ||
                            value.kind === "episode",
                        )
                        .map((value) => (
                          <Button
                            unstyled
                            type="button"
                            key={value.id}
                            onClick={() => choose(production.id, value.id)}
                            title={value.title}
                          >
                            <span>{value.title}</span>
                            <small>
                              {scriptKindLabels[value.kind]} · v{value.revision}
                              {value.status !== "draft" && (
                                <> · {scriptStatusLabels[value.status]}</>
                              )}
                            </small>
                          </Button>
                        ))}
                    </div>
                  ) : (
                    <p className="script-hint">
                      {t("script.studio.startHintPrefix")}
                      <Button
                        variant="link"
                        size="sm"
                        type="button"
                        className="text-button h-auto p-0"
                        disabled={!canWrite}
                        onClick={() => openCreate("outline")}
                      >
                        {t("script.studio.writeOutline")}
                      </Button>
                      {t("script.studio.startHintSuffix")}
                    </p>
                  )}
                </section>
                <section
                  className="script-brief"
                  aria-label={t("script.studio.briefAria")}
                >
                  <header>
                    <h2>{t("script.studio.briefHeading")}</h2>
                    <Button
                      variant="secondary"
                      size="sm"
                      type="button"
                      disabled={!canWrite}
                      onClick={openSettingsDialog}
                    >
                      {t("script.studio.editBrief")}
                    </Button>
                  </header>
                  <p className="script-brief-format">
                    {t("script.studio.briefFormat", {
                      mode:
                        production.brief.mode === "adaptation"
                          ? t("script.library.modeAdaptation")
                          : t("script.library.modeOriginal"),
                      count: production.brief.episodeCount,
                      seconds: production.brief.episodeSeconds,
                    })}
                  </p>
                  <dl>
                    {(
                      [
                        [t("script.studio.briefGenre"), production.brief.genre],
                        [
                          t("script.studio.briefAudience"),
                          production.brief.audience,
                        ],
                        [t("script.studio.briefStyle"), production.brief.style],
                        [
                          t("script.studio.briefConstraints"),
                          production.brief.constraints,
                        ],
                      ] as const
                    )
                      .filter(([, value]) => value.trim())
                      .map(([label, value]) => (
                        <div key={label}>
                          <dt>{label}</dt>
                          <dd>{value}</dd>
                        </div>
                      ))}
                  </dl>
                  {!production.brief.genre &&
                    !production.brief.audience &&
                    !production.brief.style &&
                    !production.brief.constraints && (
                      <p className="script-hint">
                        {t("script.studio.briefEmptyHint")}
                      </p>
                    )}
                  <Button
                    variant="link"
                    size="sm"
                    type="button"
                    className="text-button script-permission h-auto p-0"
                    disabled={!canWrite}
                    onClick={openSettingsDialog}
                  >
                    {t("script.studio.rightsView")}
                  </Button>
                </section>
                <details
                  className="script-overview-details"
                  key={`issues:${production.id}`}
                  onToggle={issuesToggle}
                >
                  <summary>
                    {t("script.studio.issuesSummary", {
                      count:
                        issues.length +
                        (reviewRead.value
                          ? 0
                          : production.items.reduce(
                              (sum, item) => sum + item.blockingReviewCount,
                              0,
                            )),
                    })}
                  </summary>
                  <small>{t("script.studio.issuesHint")}</small>
                  {issues.map((issue, n) => (
                    <p key={n}>
                      <Button
                        unstyled
                        type="button"
                        onClick={() => choose(production.id, issue.itemId)}
                      >
                        {issue.message}
                      </Button>
                    </p>
                  ))}
                  {production.items
                    .filter(
                      (i) =>
                        scriptImpact(
                          { head: production, items: production.items },
                          [i.id],
                        ).length,
                    )
                    .map((i) => (
                      <p key={i.id}>
                        {i.title} →{" "}
                        {scriptImpact(
                          { head: production, items: production.items },
                          [i.id],
                        )
                          .map(
                            (id) =>
                              production.items.find((x) => x.id === id)!.title,
                          )
                          .join(t("script.fieldValue.listSep"))}
                      </p>
                    ))}
                </details>
                <details
                  className="script-overview-details"
                  key={`exports:${production.id}`}
                  ref={exportHistory}
                  open={historyOpen}
                  onToggle={historyToggle}
                >
                  <summary>
                    {t("script.studio.exportHistorySummary", {
                      count: production.totals.exports,
                    })}
                  </summary>
                  <small>{t("script.studio.exportHistoryHint")}</small>
                  {(exportRead.value ?? []).map((record) => (
                    <article className="script-export-record" key={record.id}>
                      <time>
                        {formatDateTime(record.createdAt, SCRIPT_TIME_FORMAT)}
                      </time>
                      <small>
                        {" "}
                        ·{" "}
                        {record.workingCopy
                          ? t("script.studio.exportWorkingCopy")
                          : t("script.studio.exportDelivery")}
                      </small>
                      <p>{record.titles.join(t("script.studio.exportListSep"))}</p>
                      <Button
                        variant="secondary"
                        size="sm"
                        type="button"
                        disabled={!canWrite}
                        onClick={(event) =>
                          void download(
                            production,
                            record.id,
                            event.currentTarget,
                          )
                        }
                      >
                        {t("script.studio.redownload")}
                      </Button>
                      <details>
                        <summary>{t("script.common.traceInfo")}</summary>
                        <small>
                          {t("script.studio.exportRecordMeta", {
                            id: record.id,
                            revision: record.contextRevision,
                          })}
                        </small>
                      </details>
                    </article>
                  ))}
                </details>
              </div>
            )}
          </div>
        </div>
      )}
      {organizing && (
        <ContentMetadata
          entry={organizing}
          projects={boot.workspace.projects}
          client={client}
          mode="move"
          onClose={closeOrganization}
          onSaved={organizationSaved}
        />
      )}
      {dialog === "production" && (
        <CreateDialog
          title={t("script.studio.createManual")}
          onClose={closeDialog}
          onSubmit={submitProduction}
        />
      )}
      {dialog === "item" && production && (
        <CreateItemDialog
          production={production}
          initialKind={createDefaults.kind}
          initialParent={createDefaults.parentId}
          run={run}
          onClose={closeDialog}
          onCreated={itemCreated}
        />
      )}
      {dialog === "settings" && production && (
        <ProductionSettings
          key={production.id}
          production={production}
          client={client}
          run={run}
          onClose={closeDialog}
        />
      )}
      {exportSelection && (
        <ExportDialog
          production={exportSelection.production}
          onClose={closeExportSelection}
          onSubmit={submitExport}
        />
      )}
    </section>
  );
}
function ExportDialog({
  production,
  onClose,
  onSubmit,
}: {
  production: ScriptEditorProduction;
  onClose: () => void;
  onSubmit: (
    selection: { itemId: string; revision: number }[],
    workingCopy: boolean,
  ) => void;
}) {
  useLocale();
  const scriptKindLabels = getScriptKindLabels();
  const [workingCopy, setWorkingCopy] = useState(true);
  const items = production.items
    .filter((i) => i.kind === "episode" || i.kind === "scene")
    .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
  const issues = scriptStructureIssues({
    head: production,
    items: production.items,
  });
  const ready = (item: ScriptDirectoryItem) =>
    item.status === "locked" &&
    !!item.approval &&
    item.approvalCurrent &&
    item.blockingReviewCount === 0 &&
    !issues.some((issue) => issue.itemId === item.id) &&
    item.dependencies.every((ref) => {
      const dependency = production.items.find((i) => i.id === ref.itemId);
      return (
        !!dependency?.approval &&
        dependency.approval.revision === ref.revision &&
        dependency.approvalCurrent
      );
    });
  const deliveryEligible = new Set(
    items
      .filter(
        (item) =>
          ready(item) &&
          (item.kind !== "scene" ||
            items.some(
              (parent) => parent.id === item.parentId && ready(parent),
            )),
      )
      .map((i) => i.id),
  );
  const copyEligible = new Set(
    items
      .filter(
        (item) =>
          item.hasText ||
          (item.kind === "episode" &&
            items.some((child) => child.parentId === item.id && child.hasText)),
      )
      .map((item) => item.id),
  );
  const eligible = workingCopy ? copyEligible : deliveryEligible;
  const [selected, setSelected] = useState(() => new Set(copyEligible));
  return (
    <StudioDialog title={t("script.studio.exportWord")} onClose={onClose}>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (selected.size)
            onSubmit(
              items
                .filter((i) => selected.has(i.id))
                .map((i) => ({ itemId: i.id, revision: i.revision })),
              workingCopy,
            );
        }}
      >
        <Field>
          {t("script.export.purpose")}
          <Select
            aria-label={t("script.export.purpose")}
            value={workingCopy ? "working-copy" : "delivery"}
            onChange={(event) => {
              const copy = event.target.value === "working-copy";
              setWorkingCopy(copy);
              setSelected(new Set(copy ? copyEligible : deliveryEligible));
            }}
          >
            <option value="working-copy">
              {t("script.export.purposeWorkingCopy")}
            </option>
            <option value="delivery">
              {t("script.export.purposeDelivery")}
            </option>
          </Select>
        </Field>
        <p className="script-hint">
          {workingCopy
            ? t("script.export.hintWorkingCopy")
            : t("script.export.hintDelivery")}
          {t("script.export.hintSceneIncludeParent")}
        </p>
        <fieldset className="script-export-items">
          <legend>{t("script.export.itemsLegend")}</legend>
          {items.length > 0 && (
            <div className="script-export-toolbar">
              <span>
                {t("script.export.selectedCount", {
                  selected: selected.size,
                  eligible: eligible.size,
                })}
              </span>
              <div className="script-export-toolbar-actions">
                <Button
                  variant="link"
                  size="xs"
                  disabled={
                    eligible.size === 0 || selected.size === eligible.size
                  }
                  onClick={() => setSelected(new Set(eligible))}
                >
                  {t("script.export.selectAll")}
                </Button>
                <Button
                  variant="link"
                  size="xs"
                  disabled={selected.size === 0}
                  onClick={() => setSelected(new Set())}
                >
                  {t("script.export.clearSelection")}
                </Button>
              </div>
            </div>
          )}
          {items.map((item) => (
            <label key={item.id} className="script-checkbox">
              <Checkbox
                checked={selected.has(item.id)}
                disabled={!eligible.has(item.id)}
                onChange={(event) =>
                  setSelected((previous) => {
                    const next = new Set(previous);
                    if (event.target.checked) {
                      next.add(item.id);
                      const parentId = item.parentId;
                      if (parentId) next.add(parentId);
                    } else {
                      next.delete(item.id);
                      for (const child of items)
                        if (child.parentId === item.id) next.delete(child.id);
                    }
                    return next;
                  })
                }
              />
              {scriptKindLabels[item.kind]} · {item.title} · v{item.revision}
              {!eligible.has(item.id) &&
                (workingCopy
                  ? t("script.export.noSavedText")
                  : t("script.export.needsLock"))}
            </label>
          ))}
          {!items.length && (
            <p className="text-muted-foreground">
              {t("script.export.emptyItems")}
            </p>
          )}
        </fieldset>
        <DialogFooter>
          <Button variant="secondary" onClick={onClose}>
            {t("script.common.cancel")}
          </Button>
          <Button
            variant="primary"
            className="primary"
            type="submit"
            disabled={!selected.size}
          >
            {t("script.export.submit")}
          </Button>
        </DialogFooter>
      </form>
    </StudioDialog>
  );
}
function CreateDialog({
  title,
  onClose,
  onSubmit,
}: {
  title: string;
  onClose: () => void;
  onSubmit: (title: string) => Promise<void>;
}) {
  useLocale();
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  return (
    <StudioDialog title={title} onClose={onClose} compact>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError("");
          try {
            await onSubmit(name);
          } catch (e) {
            setError((e as Error).message);
          } finally {
            setBusy(false);
          }
        }}
      >
        <Field>
          {t("script.createDialog.name")}
          <Input
            aria-label={t("script.createDialog.name")}
            placeholder={t("script.createDialog.name")}
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={180}
            required
          />
        </Field>
        {error && <FieldError>{error}</FieldError>}
        <DialogFooter>
          <Button variant="secondary" disabled={busy} onClick={onClose}>
            {t("script.common.cancel")}
          </Button>
          <Button
            variant="primary"
            className="primary"
            type="submit"
            disabled={busy || !name.trim()}
          >
            {busy
              ? t("script.createDialog.creating")
              : t("script.createDialog.submit")}
          </Button>
        </DialogFooter>
      </form>
    </StudioDialog>
  );
}
function CreateItemDialog({
  production,
  initialKind,
  initialParent,
  run,
  onClose,
  onCreated,
}: {
  production: ScriptEditorProduction;
  initialKind: ScriptItem["kind"];
  initialParent?: string;
  run: ScriptRun;
  onClose: () => void;
  onCreated: (id: string) => void;
}) {
  useLocale();
  const scriptCreateLabels = getScriptCreateLabels();
  const scriptKindLabels = getScriptKindLabels();
  const [kind, setKind] = useState<ScriptItem["kind"]>(initialKind);
  const [title, setTitle] = useState("");
  const [parent, setParent] = useState(initialParent ?? "");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  return (
    <StudioDialog title={scriptCreateLabels[kind]} onClose={onClose} compact>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError("");
          try {
            const draft = emptyScriptDraft(title, production.items.length);
            if (kind === "scene") {
              const episode = production.items.find(
                (i) => i.id === parent && i.kind === "episode",
              );
              if (!episode) throw new Error(t("script.createItem.missingEpisode"));
              draft.parentId = episode.id;
              draft.dependencies = [
                { itemId: episode.id, revision: episode.revision },
              ];
            }
            const receipt = await run({
              action: "create-item",
              productionId: production.id,
              kind,
              draft,
            });
            onCreated(receipt.entityId);
          } catch (e) {
            setError((e as Error).message);
          } finally {
            setBusy(false);
          }
        }}
      >
        <Field>
          {t("script.createItem.type")}
          <Select
            aria-label={t("script.createItem.typeAria")}
            value={kind}
            onChange={(e) => setKind(e.target.value as ScriptItem["kind"])}
          >
            {scriptItemKinds.map((k) => (
              <option key={k} value={k}>
                {scriptKindLabels[k]}
              </option>
            ))}
          </Select>
        </Field>
        <Field>
          {t("script.createItem.title")}
          <Input
            aria-label={t("script.createItem.titleAria")}
            placeholder={t("script.createItem.titlePlaceholder")}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            required
            maxLength={180}
          />
        </Field>
        {kind === "scene" && (
          <Field>
            {t("script.createItem.parentEpisode")}
            <Select
              aria-label={t("script.createItem.parentEpisode")}
              value={parent}
              onChange={(e) => setParent(e.target.value)}
              required
            >
              <option value="">{t("script.common.choose")}</option>
              {production.items
                .filter((i) => i.kind === "episode")
                .map((i) => (
                  <option key={i.id} value={i.id}>
                    {i.title}
                  </option>
                ))}
            </Select>
          </Field>
        )}
        {error && <FieldError>{error}</FieldError>}
        <DialogFooter>
          <Button variant="secondary" disabled={busy} onClick={onClose}>
            {t("script.common.cancel")}
          </Button>
          <Button
            variant="primary"
            className="primary"
            type="submit"
            disabled={busy || !title.trim()}
          >
            {t("script.createItem.submit")}
          </Button>
        </DialogFooter>
      </form>
    </StudioDialog>
  );
}
function ProductionSettings({
  production,
  client,
  run,
  onClose,
}: {
  production: ScriptEditorProduction;
  client: WorkspaceClient;
  run: ScriptRun;
  onClose: () => void;
}) {
  useLocale();
  const [value, setValue] = useState(() => structuredClone(production));
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const brief = value.brief;
  const template = value.template;
  const people = client.boot!.workspace.actants.filter(
    (a) =>
      a.kind === "human" &&
      client
        .boot!.workspace.projects.find((p) => p.id === production.projectId)
        ?.members.includes(a.principalId),
  );
  return (
    <StudioDialog title={t("script.studio.settings")} onClose={onClose}>
      <form
        className="script-settings"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError("");
          try {
            await run({
              action: "update-production",
              productionId: value.id,
              expectedRevision: value.revision,
              title: value.title,
              brief,
              reviewerPrincipalIds: value.reviewerPrincipalIds,
              template,
            });
            onClose();
          } catch (e) {
            setError((e as Error).message);
          } finally {
            setBusy(false);
          }
        }}
      >
        <p className="script-hint">{t("script.settings.hint")}</p>
        <Field>
          {t("script.settings.title")}
          <Input
            value={value.title}
            required
            maxLength={180}
            onChange={(e) => setValue({ ...value, title: e.target.value })}
          />
        </Field>
        <div className="script-form-grid">
          <Field>
            {t("script.settings.mode")}
            <Select
              value={brief.mode}
              onChange={(e) =>
                setValue({
                  ...value,
                  brief: {
                    ...brief,
                    mode: e.target.value as "original" | "adaptation",
                  },
                })
              }
            >
              <option value="original">{t("script.library.modeOriginal")}</option>
              <option value="adaptation">
                {t("script.library.modeAdaptation")}
              </option>
            </Select>
          </Field>
          <Field>
            {t("script.settings.episodeCount")}
            <Input
              type="number"
              min={1}
              max={500}
              value={brief.episodeCount}
              onChange={(e) =>
                setValue({
                  ...value,
                  brief: { ...brief, episodeCount: Number(e.target.value) },
                })
              }
            />
          </Field>
          <Field>
            {t("script.settings.episodeSeconds")}
            <Input
              type="number"
              min={15}
              max={14400}
              value={brief.episodeSeconds}
              onChange={(e) =>
                setValue({
                  ...value,
                  brief: { ...brief, episodeSeconds: Number(e.target.value) },
                })
              }
            />
          </Field>
        </div>
        {(
          [
            ["audience", t("script.settings.audience"), 2000],
            ["genre", t("script.settings.genre"), 500],
            ["style", t("script.settings.style"), 5000],
            ["constraints", t("script.settings.constraints"), 10000],
            ["rightsStatement", t("script.settings.rightsStatement"), 5000],
          ] as const
        ).map(([field, label, max]) => (
          <Field key={field}>
            {label}
            <Textarea
              rows={2}
              maxLength={max}
              value={brief[field]}
              onChange={(e) =>
                setValue({
                  ...value,
                  brief: { ...brief, [field]: e.target.value },
                })
              }
            />
          </Field>
        ))}
        <fieldset>
          <legend>{t("script.settings.reviewersLegend")}</legend>
          {people.map((a) => (
            <label key={a.id} className="script-checkbox">
              <Checkbox
                checked={value.reviewerPrincipalIds.includes(a.principalId)}
                onChange={(e) =>
                  setValue({
                    ...value,
                    reviewerPrincipalIds: e.target.checked
                      ? [
                          ...new Set([
                            ...value.reviewerPrincipalIds,
                            a.principalId,
                          ]),
                        ]
                      : value.reviewerPrincipalIds.filter(
                          (id) => id !== a.principalId,
                        ),
                  })
                }
              />
              {a.name}
            </label>
          ))}
        </fieldset>
        <details>
          <summary>{t("script.settings.templateSummary")}</summary>
          <div className="mt-2 flex flex-col gap-3">
            <Field>
              {t("script.settings.templateTitle")}
              <Input
                value={template.title}
                maxLength={100}
                required
                onChange={(e) =>
                  setValue({
                    ...value,
                    template: { ...template, title: e.target.value },
                  })
                }
              />
            </Field>
            <Field>
              {t("script.settings.sceneHeading")}
              <Input
                value={template.sceneHeading}
                maxLength={80}
                required
                onChange={(e) =>
                  setValue({
                    ...value,
                    template: { ...template, sceneHeading: e.target.value },
                  })
                }
              />
            </Field>
            <div className="script-form-grid">
              <Field>
                {t("script.settings.font")}
                <Select
                  value={template.font}
                  onChange={(e) =>
                    setValue({
                      ...value,
                      template: {
                        ...template,
                        font: e.target.value as typeof template.font,
                      },
                    })
                  }
                >
                  {["宋体", "等线", "Microsoft YaHei", "Arial"].map((font) => (
                    <option key={font}>{font}</option>
                  ))}
                </Select>
              </Field>
              <Field>
                {t("script.settings.fontSize")}
                <Input
                  type="number"
                  min={9}
                  max={24}
                  value={template.fontSize}
                  onChange={(e) =>
                    setValue({
                      ...value,
                      template: {
                        ...template,
                        fontSize: Number(e.target.value),
                      },
                    })
                  }
                />
              </Field>
            </div>
            {(
              [
                ["includeNotes", t("script.settings.includeNotes")],
                ["includeContinuity", t("script.settings.includeContinuity")],
                ["pageBreakEpisodes", t("script.settings.pageBreakEpisodes")],
              ] as const
            ).map(([key, label]) => (
              <label key={key} className="script-checkbox">
                <Checkbox
                  checked={template[key]}
                  onChange={(e) =>
                    setValue({
                      ...value,
                      template: { ...template, [key]: e.target.checked },
                    })
                  }
                />
                {label}
              </label>
            ))}
          </div>
        </details>
        {error && <FieldError>{error}</FieldError>}
        <DialogFooter>
          <Button variant="secondary" disabled={busy} onClick={onClose}>
            {t("script.common.cancel")}
          </Button>
          <Button
            variant="primary"
            className="primary"
            type="submit"
            disabled={busy || !value.reviewerPrincipalIds.length}
          >
            {busy ? t("script.settings.saving") : t("script.settings.submit")}
          </Button>
        </DialogFooter>
      </form>
    </StudioDialog>
  );
}
