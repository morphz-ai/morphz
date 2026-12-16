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
  scriptKindLabels,
  scriptStructureIssues,
  scriptImpact,
  type ScriptGeneration,
  type ScriptItem,
} from "../../../packages/core/src/script-studio.js";
import { contentOwnershipTitle } from "../../../packages/core/src/content.js";
import { ContentMetadata } from "./ContentMetadata.js";
import type { WorkspaceClient } from "./client.js";
import { StudioDialog } from "./features/script/StudioDialog.js";
import { ScriptItemEditor } from "./ScriptStudioEditor.js";
import {
  scriptDisplayTime,
  scriptStatusLabels,
} from "../../../packages/core/src/script-studio-presentation.js";
import type { ScriptEditorProduction } from "./script-editor-reader.js";
import type { ScriptDirectoryItem } from "../../../packages/core/src/script-editor.js";
import {
  ScriptStudioNavigation,
  scriptCreateLabels,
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
      label: "剧本设置",
      icon: <Settings2 />,
      onSelect: openSettingsDialog,
      disabled: !canWrite,
    },
    {
      label: "设置项目",
      text: contentOwnershipTitle(space),
      icon: <Folder />,
      onSelect: openOrganization,
      disabled: !canWrite,
    },
    {
      label: "构思新剧",
      icon: <Sparkles />,
      onSelect: onConceive,
      disabled: !canWrite,
    },
    {
      label: "手动新建剧本",
      icon: <FilePlus2 />,
      onSelect: openProductionDialog,
      disabled: !canWrite,
    },
  ];
  return (
    <section
      ref={studio}
      className="script-studio"
      aria-label="剧本工作区"
      aria-busy={busy}
    >
      <header className="script-toolbar" data-library={library || undefined}>
        {!library && (
          <Button
            unstyled
            ref={directoryTrigger}
            type="button"
            className="script-directory-toggle"
            aria-label="剧本目录开关"
            aria-expanded={directoryOpen}
            aria-controls={directoryId}
            title={`${directoryOpen ? "收起" : "展开"}目录 · ${item ? item.title : "概览"}`}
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
            aria-label="全部剧本"
            title="全部剧本"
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
                aria-label="当前剧本"
                title={`${production.title} · 归属项目：${contentOwnershipTitle(space)}`}
                onClick={() => choose(production.id)}
              >
                {production.title}
              </Button>
            </h2>
          ) : (
            <h2
              aria-label={library ? "剧本列表" : "当前剧本"}
              title={
                library
                  ? "剧本"
                  : `${production?.title ?? ""} · 归属项目：${contentOwnershipTitle(space)}`
              }
              tabIndex={-1}
              data-script-focus-anchor={!item || library || undefined}
            >
              {library ? "剧本" : production?.title}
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
                  ? "全部剧本"
                  : `归属项目：${contentOwnershipTitle(space)}`
              }
            >
              <Folder />
              <span>
                {library && globalLibrary
                  ? "全部剧本"
                  : contentOwnershipTitle(space)}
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
              构思新剧
            </Button>
            <Button
              variant="secondary"
              size="sm"
              type="button"
              title="手动新建剧本"
              aria-label="手动新建剧本"
              onClick={openProductionDialog}
              disabled={!canWrite}
            >
              <FilePlus2 />
              {library && <span>手动新建剧本</span>}
            </Button>
          </>
        ) : item ? (
          <div className="script-item-controls" ref={setToolbarTarget} />
        ) : production ? (
          <ComposerOptions
            label="剧本选项"
            menuLabel="剧本选项菜单"
            below
            options={studioOptions}
          />
        ) : null}
        {!library && production && onAssociateProject && (
          <Button
            variant="secondary"
            size="sm"
            type="button"
            aria-label="关联项目"
            title="把此剧本关联到某个项目主页"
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
                  onNotice(`已关联到项目「${result.projectTitle}」。`);
                } else if (result.status === "unbound") {
                  setAssociatedProject(null);
                  onNotice("已取消项目关联。");
                }
              });
            }}
          >
            <Folder className="w-3.5 h-3.5" aria-hidden="true" />
            <span>
              {associatedProject?.productionId === production.id
                ? `已关联：${associatedProject.projectTitle}`
                : "关联项目"}
            </span>
          </Button>
        )}
        {!library && production && (
          <Button
            unstyled
            ref={exportTrigger}
            type="button"
            className="icon-button"
            aria-label="导出 Word"
            title="导出 Word"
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
              查看导出历史
            </Button>
            <Button
              unstyled
              type="button"
              className="icon-button"
              aria-label="关闭导出提示"
              title="关闭导出提示"
              onClick={closeExportStatus}
            >
              <X />
            </Button>
          </div>
        )}
      {executionIssue && (
        <p className="script-warning" role="status">
          {executionIssue} 手动编辑不受影响。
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
          {editorRead.error || "正在打开剧本…"}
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
                <section className="script-writing-start" aria-label="创作入口">
                  <header>
                    <h2>
                      {production.items.some(
                        (value) =>
                          value.kind === "episode" || value.kind === "outline",
                      )
                        ? "继续创作"
                        : "开始创作"}
                    </h2>
                    <Button
                      variant="secondary"
                      size="sm"
                      type="button"
                      disabled={!canWrite}
                      onClick={() => openCreate("episode")}
                    >
                      新建一集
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
                      从任意一集开始，也可以先
                      <Button
                        variant="link"
                        size="sm"
                        type="button"
                        className="text-button h-auto p-0"
                        disabled={!canWrite}
                        onClick={() => openCreate("outline")}
                      >
                        写全剧大纲
                      </Button>
                      。设定、角色和资料可随时补充。
                    </p>
                  )}
                </section>
                <section className="script-brief" aria-label="创作简报">
                  <header>
                    <h2>创作简报</h2>
                    <Button
                      variant="secondary"
                      size="sm"
                      type="button"
                      disabled={!canWrite}
                      onClick={openSettingsDialog}
                    >
                      编辑简报
                    </Button>
                  </header>
                  <p className="script-brief-format">
                    {production.brief.mode === "adaptation" ? "改编" : "原创"} ·{" "}
                    {production.brief.episodeCount} 集 · 每集{" "}
                    {production.brief.episodeSeconds} 秒
                  </p>
                  <dl>
                    {(
                      [
                        ["题材", production.brief.genre],
                        ["受众", production.brief.audience],
                        ["风格", production.brief.style],
                        ["创作限制", production.brief.constraints],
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
                        可补充题材、受众、风格与制作限制；不影响先写正文。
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
                    资料来源与使用说明：查看
                  </Button>
                </section>
                <details
                  className="script-overview-details"
                  key={`issues:${production.id}`}
                  onToggle={issuesToggle}
                >
                  <summary>
                    结构检查与修改影响（
                    {issues.length +
                      (reviewRead.value
                        ? 0
                        : production.items.reduce(
                            (sum, item) => sum + item.blockingReviewCount,
                            0,
                          ))}
                    ）
                  </summary>
                  <small>
                    仅检查版本依赖、分集归属和阻断意见，不代表戏剧质量审查。
                  </small>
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
                          .join("、")}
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
                  <summary>导出历史（{production.totals.exports}）</summary>
                  <small>
                    按保存的版本和模板重新生成；不代表制作方已收到。
                  </small>
                  {(exportRead.value ?? []).map((record) => (
                    <article className="script-export-record" key={record.id}>
                      <time>{scriptDisplayTime(record.createdAt)}</time>
                      <small>
                        {" "}
                        · {record.workingCopy ? "创作文稿" : "正式交付"}
                      </small>
                      <p>{record.titles.join("；")}</p>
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
                        重新下载
                      </Button>
                      <details>
                        <summary>追溯信息</summary>
                        <small>
                          导出记录：{record.id} · 剧本规范 v
                          {record.contextRevision}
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
          title="手动新建剧本"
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
    <StudioDialog title="导出 Word" onClose={onClose}>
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
          导出用途
          <Select
            aria-label="导出用途"
            value={workingCopy ? "working-copy" : "delivery"}
            onChange={(event) => {
              const copy = event.target.value === "working-copy";
              setWorkingCopy(copy);
              setSelected(new Set(copy ? copyEligible : deliveryEligible));
            }}
          >
            <option value="working-copy">创作文稿 · 无需审阅</option>
            <option value="delivery">正式交付 · 仅已审阅锁稿版本</option>
          </Select>
        </Field>
        <p className="script-hint">
          {workingCopy
            ? "导出已保存的正文，不改变文稿状态；文件标记为创作副本，不含本机未保存的修改。"
            : "正式交付只包含审阅有效的锁定稿。"}
          选择分场时同时包含所属集。
        </p>
        <fieldset className="script-export-items">
          <legend>导出内容</legend>
          {items.length > 0 && (
            <div className="script-export-toolbar">
              <span>
                已选 {selected.size} / {eligible.size} 项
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
                  全选
                </Button>
                <Button
                  variant="link"
                  size="xs"
                  disabled={selected.size === 0}
                  onClick={() => setSelected(new Set())}
                >
                  清空选择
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
                (workingCopy ? " · 尚无已保存正文" : " · 需完成审阅锁稿")}
            </label>
          ))}
          {!items.length && (
            <p className="text-muted-foreground">尚无分集或分场。</p>
          )}
        </fieldset>
        <DialogFooter>
          <Button
            variant="secondary"
            onClick={onClose}
          >
            取消
          </Button>
          <Button
            variant="primary"
            className="primary"
            type="submit"
            disabled={!selected.size}
          >
            导出所选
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
          剧本名称
          <Input
            aria-label="剧本名称"
            placeholder="剧本名称"
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={180}
            required
          />
        </Field>
        {error && <FieldError>{error}</FieldError>}
        <DialogFooter>
          <Button
            variant="secondary"
            disabled={busy}
            onClick={onClose}
          >
            取消
          </Button>
          <Button
            variant="primary"
            className="primary"
            type="submit"
            disabled={busy || !name.trim()}
          >
            {busy ? "创建中…" : "创建"}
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
              if (!episode) throw new Error("请先选择所属分集。");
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
          类型
          <Select
            aria-label="条目类型"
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
          标题
          <Input
            aria-label="条目标题"
            placeholder="输入条目标题"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            required
            maxLength={180}
          />
        </Field>
        {kind === "scene" && (
          <Field>
            所属分集
            <Select
              aria-label="所属分集"
              value={parent}
              onChange={(e) => setParent(e.target.value)}
              required
            >
              <option value="">请选择</option>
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
          <Button
            variant="secondary"
            disabled={busy}
            onClick={onClose}
          >
            取消
          </Button>
          <Button
            variant="primary"
            className="primary"
            type="submit"
            disabled={busy || !title.trim()}
          >
            创建条目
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
    <StudioDialog title="剧本设置" onClose={onClose}>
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
        <p className="script-hint">
          创作要求、资料说明或审阅人变更需要重新审阅；改名和 Word
          排版不影响已批准的稿件。
        </p>
        <Field>
          剧名
          <Input
            value={value.title}
            required
            maxLength={180}
            onChange={(e) => setValue({ ...value, title: e.target.value })}
          />
        </Field>
        <div className="script-form-grid">
          <Field>
            创作方式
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
              <option value="original">原创</option>
              <option value="adaptation">改编</option>
            </Select>
          </Field>
          <Field>
            集数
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
            每集秒数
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
            ["audience", "受众", 2000],
            ["genre", "题材", 500],
            ["style", "风格", 5000],
            ["constraints", "制作约束", 10000],
            ["rightsStatement", "资料来源与使用说明", 5000],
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
          <legend>指定审阅人（人工）</legend>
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
          <summary>Word 交付模板</summary>
          <div className="mt-2 flex flex-col gap-3">
            <Field>
              模板标题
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
              场景标题前缀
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
                字体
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
                字号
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
                ["includeNotes", "包含制作说明"],
                ["includeContinuity", "包含连续性说明"],
                ["pageBreakEpisodes", "按分集分页"],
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
          <Button
            variant="secondary"
            disabled={busy}
            onClick={onClose}
          >
            取消
          </Button>
          <Button
            variant="primary"
            className="primary"
            type="submit"
            disabled={busy || !value.reviewerPrincipalIds.length}
          >
            {busy ? "保存中…" : "保存规范"}
          </Button>
        </DialogFooter>
      </form>
    </StudioDialog>
  );
}
