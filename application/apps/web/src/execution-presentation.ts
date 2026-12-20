import { isObjectToolName } from "../../../packages/core/src/application-names.js";
import {
  jobStatusLabel,
  type ExecutionSnapshot,
} from "../../../packages/core/src/execution.js";
import type { LiveMessage } from "../../../packages/core/src/live-conversation.js";
import type { Workspace } from "../../../packages/core/src/model.js";
import {
  currentScriptDraft,
  scriptKindLabels,
} from "../../../packages/core/src/script-studio.js";
import { t, type MessageKey } from "./i18n/index.js";

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const text = (value: unknown) =>
  typeof value === "string" ? value.trim() : "";
const short = (value: string) => value.replace(/\s+/g, " ").slice(0, 160);

/** Discovery is only a transport wrapper. Project known operations onto the
 * existing display paths; never execute, validate or infer authority here. */
function operationRequest(id: string, parameters: Record<string, unknown>) {
  const actions: Record<string, string> = {
    "input.read": "read-input",
    "connection.status": "connection-status",
    "conversations.search": "conversation-search",
    "content.list": "list",
    "content.search": "search",
    "content.create-document": "create-document",
    "content.revise-document": "revise-document",
    "content.organize": "organize-content",
    "content.archive": "archive-content",
    "content.unarchive": "unarchive-content",
    "content.pin": "pin-content",
    "content.star": "star-content",
    "content.storage-candidates": "storage-candidates",
    "content.tags.list": "content-tags-list",
    "content.tags.update": "content-tags-update",
    "channels.attach-reply": "attach-reply",
    "content.link": "link",
    "content.update-relation": "update-relation",
    "content.unlink": "unlink",
    "content.relations": "relations",
    "content.graph": "content-graph",
    "content.annotate": "annotate",
    "table.create": "create-interactive",
    "table.revise": "revise-interactive",
    "table.patch": "patch-interactive",
    "browser.control": "browser",
    "reader.import": "reader-import",
  };
  const action = actions[id];
  if (action)
    return action === "reader-import"
      ? { action, readerImport: parameters }
      : { ...parameters, action };
  const [domain, name, extra] = id.split(".");
  if (!name || extra) return null;
  const nested: Record<string, [string, string, readonly string[]]> = {
    reader: [
      "reader",
      "reader",
      [
        "catalog",
        "marks",
        "mark-add",
        "mark-update",
        "mark-remove",
        "mark-restore",
        "save-position",
        "ocr",
      ],
    ],
    applications: ["applications", "applications", ["list", "launch"]],
    profile: ["profile", "profile", ["read", "update", "propose"]],
    cognitive: [
      "cognitive",
      "cognitive",
      ["list", "describe", "invoke", "status", "recover"],
    ],
    projects: [
      "projects",
      "management",
      [
        "list",
        "overview",
        "create",
        "rename",
        "update",
        "archive",
        "restore",
        "delete",
      ],
    ],
    conversations: [
      "conversations",
      "management",
      ["list", "rename", "archive", "restore"],
    ],
    bookmarks: [
      "bookmarks",
      "bookmarks",
      ["list", "add", "update", "remove", "restore"],
    ],
    "work-tasks": [
      "work-task",
      "workTask",
      [
        "list",
        "create",
        "version",
        "responses",
        "revise",
        "cancel",
        "restore",
        "comment",
        "deliver",
        "complete",
        "review",
        "order",
        "reorder",
        "reorder-batch",
        "start",
        "runs",
        "run-status",
        "stop",
        "pause",
        "resume",
      ],
    ],
    collaborators: [
      "collaborators",
      "collaborators",
      ["list", "invoke", "wait", "cancel", "invocations"],
    ],
    routines: [
      "routines",
      "routines",
      [
        "list",
        "feed",
        "get",
        "history",
        "create",
        "update",
        "pause",
        "resume",
        "cancel",
        "run",
        "retry",
      ],
    ],
  };
  const route = nested[domain!];
  if (route?.[2].includes(name))
    return { action: route[0], [route[1]]: { ...parameters, action: name } };
  if (domain === "tasks") {
    const taskActions: Record<string, string> = {
      list: "list-tasks",
      create: "create-task",
      revise: "revise-task",
      reorder: "reorder-tasks",
      arrange: "arrange-task",
      start: "start-task",
      cancel: "cancel-task",
      status: "task-status",
      control: "control-task",
      finish: "finish-task",
    };
    if (taskActions[name]) return { ...parameters, action: taskActions[name] };
  }
  if (domain === "script") {
    const commands = [
      "create-production",
      "create-item",
      "revise-item",
      "restore-item",
      "submit-candidate",
      "add-review",
    ];
    return {
      action: "script",
      script: commands.includes(name)
        ? { action: "command", command: { ...parameters, action: name } }
        : { ...parameters, action: name },
    };
  }
  return null;
}

function readerPresentation(args: Record<string, unknown>, state: Workspace) {
  const action = text(args.action);
  const titleKeys: Record<string, MessageKey> = {
    catalog: "execution.presentation.reader.catalog",
    entries: "execution.presentation.reader.entries",
    section: "execution.presentation.reader.section",
    marks: "execution.presentation.reader.marks",
    "mark-add": "execution.presentation.reader.markAdd",
    "mark-update": "execution.presentation.reader.markUpdate",
    "mark-remove": "execution.presentation.reader.markRemove",
    "mark-restore": "execution.presentation.reader.markRestore",
    "save-position": "execution.presentation.reader.savePosition",
    ocr: "execution.presentation.reader.ocr",
  };
  const title = titleKeys[action] ? t(titleKeys[action]!) : `reader.${action}`;
  const artifact = state.artifacts.find((item) => item.id === args.artifactId);
  // Never label an old read using today's chapter list or renamed title.
  const version =
    artifact?.versions.find((item) => item.revision === args.revision) ??
    (artifact?.revision === args.revision ? artifact : undefined);
  const publication =
    version?.content.kind === "publication" ? version.content : undefined;
  const location = record(args.location);
  const sectionId = text(args.sectionId ?? location.sectionId);
  const section = publication?.sections.find((item) => item.id === sectionId);
  // A volume heading can also contain a long date-range synopsis. Keep its
  // exact leading heading in the scan row, rather than repeating that synopsis
  // on every slice. Other chapter naming formats stay intact.
  const sectionLabel =
    section?.title.match(/^(卷\S{1,16}?【[^】]+】)/u)?.[1] ||
    section?.title ||
    sectionId;
  const scope = [
    version
      ? t("execution.presentation.reader.bookTitle", {
          title: short(version.title).slice(0, 48),
        })
      : text(args.artifactId),
    typeof args.revision === "number" ? `v${args.revision}` : "",
    short(sectionLabel).slice(0, 48),
  ];
  if (action === "section" && args.cursor) {
    scope.push(t("execution.presentation.reader.continue"));
  } else if (action === "section") {
    const offset = typeof args.offset === "number" ? args.offset : 0;
    const limit = typeof args.limit === "number" ? args.limit : 3000;
    const end = Math.min(offset + limit, section?.characters ?? Infinity);
    scope.push(
      end > offset
        ? t("execution.presentation.reader.charRange", {
            start: (offset + 1).toLocaleString("en-US"),
            end: end.toLocaleString("en-US"),
          })
        : t("execution.presentation.reader.offsetLimit", {
            offset: offset.toLocaleString("en-US"),
            limit: limit.toLocaleString("en-US"),
          }),
    );
  }
  if (action === "catalog") scope.push(text(args.query));
  if (!scope.some(Boolean)) scope.push(text(args.markId));
  return { title, detail: short(scope.filter(Boolean).join(" · ")) };
}

// Date.parse normalizes the timezone but drops the sub-millisecond
// precision the Runtime uses to order closely spaced observations.
function creationTime(timestamp: string) {
  const milliseconds = Date.parse(timestamp);
  if (!Number.isFinite(milliseconds))
    return { milliseconds: Number.NEGATIVE_INFINITY, nanoseconds: 0 };
  const fraction =
    /\.(\d+)(?:Z|[+-]\d{2}:?\d{2})$/i.exec(timestamp)?.[1] ?? "";
  return {
    milliseconds,
    nanoseconds: Number(fraction.slice(3).padEnd(6, "0").slice(0, 6)),
  };
}

export function isNewerObservation(next: string, current: string) {
  const a = creationTime(next);
  const b = creationTime(current);
  return (
    Number.isFinite(b.milliseconds) &&
    (a.milliseconds > b.milliseconds ||
      (a.milliseconds === b.milliseconds && a.nanoseconds > b.nanoseconds))
  );
}

/** Present the bounded Job window in the Runtime's newest-first page order.
 * Updates and completion times do not change the order of earlier steps. */
export function executionJobsInReadingOrder(
  jobs: readonly ExecutionSnapshot["jobs"][number][],
): ExecutionSnapshot["jobs"] {
  return jobs
    .map((job) => ({ job, ...creationTime(job.created_at) }))
    .sort(
      (a, b) =>
        b.milliseconds - a.milliseconds ||
        b.nanoseconds - a.nanoseconds ||
        b.job.id.localeCompare(a.job.id),
    )
    .map(({ job }) => job);
}

/** The adapter has already bound these strings to the exact Job and returned
 * receipt. Never recover an annotation from raw request JSON or a nearby step. */
export function executionJobPresentation(
  job: ExecutionSnapshot["jobs"][number],
  state: Workspace,
) {
  const fallback = executionPresentation(job.tool_name, job.request, state);
  return {
    ...fallback,
    title:
      text(job.annotation?.intent) ||
      interactionTitle(job.tool_name, job.interaction_action) ||
      fallback.title,
    result: job.result_event_id ? text(job.annotation?.result) || null : null,
  };
}

// These labels describe the requested action only. Paths, form values,
// clipboard contents and page addresses stay out of the activity list.
const tabActionKeys = new Map<string, MessageKey>(
  Object.entries({
    open: "execution.presentation.tab.open",
    pages: "execution.presentation.tab.pages",
    claim: "execution.presentation.tab.claim",
    navigate: "execution.presentation.tab.navigate",
    snapshot: "execution.presentation.tab.snapshot",
    frames: "execution.presentation.tab.frames",
    wait: "execution.presentation.tab.wait",
    close: "execution.presentation.tab.close",
    fill: "execution.presentation.tab.fill",
    click: "execution.presentation.tab.click",
    key: "execution.presentation.tab.key",
    scroll: "execution.presentation.tab.scroll",
    drag: "execution.presentation.tab.drag",
    file: "execution.presentation.tab.file",
    download: "execution.presentation.tab.download",
    upload: "execution.presentation.tab.upload",
    collect: "execution.presentation.tab.collect",
  }),
);
const windowActionKeys = new Map<string, MessageKey>(
  Object.entries({
    status: "execution.presentation.win.status",
    windows: "execution.presentation.win.windows",
    displays: "execution.presentation.win.displays",
    launch: "execution.presentation.win.launch",
    observe: "execution.presentation.win.observe",
    press: "execution.presentation.win.press",
    show_menu: "execution.presentation.win.showMenu",
    set_value: "execution.presentation.win.setValue",
    read_text: "execution.presentation.win.readText",
    replace_text: "execution.presentation.win.replaceText",
    set_scroll: "execution.presentation.win.setScroll",
    click: "execution.presentation.win.click",
    double_click: "execution.presentation.win.doubleClick",
    right_click: "execution.presentation.win.rightClick",
    long_press: "execution.presentation.win.longPress",
    hover: "execution.presentation.win.hover",
    drag: "execution.presentation.win.drag",
    scroll: "execution.presentation.win.scroll",
    horizontal_scroll: "execution.presentation.win.horizontalScroll",
    type: "execution.presentation.win.type",
    key: "execution.presentation.win.key",
    shortcut: "execution.presentation.win.shortcut",
    focus: "execution.presentation.win.focus",
    move_window: "execution.presentation.win.moveWindow",
    resize_window: "execution.presentation.win.resizeWindow",
    minimize: "execution.presentation.win.minimize",
    zoom: "execution.presentation.win.zoom",
    menu_pick: "execution.presentation.win.menuPick",
    menu_item: "execution.presentation.win.menuItem",
    clipboard_read: "execution.presentation.win.clipboardRead",
    clipboard_write: "execution.presentation.win.clipboardWrite",
    release: "execution.presentation.win.release",
  }),
);
export function interactionTitle(tool: string, action?: string) {
  if (!action) return;
  if (tool === "browser_use") {
    const key = tabActionKeys.get(action);
    return key ? t(key) : undefined;
  }
  if (tool === "computer_use") {
    const key = windowActionKeys.get(action);
    return key ? t(key) : undefined;
  }
}

/** Describe the observed request, not an invented outcome or a model summary.
 * Only allowlisted display fields are used; route metadata and credentials stay out. */
export function executionPresentation(
  tool: string,
  request: unknown,
  state: Workspace,
): { title: string; detail: string } {
  const args = record(request);
  if (tool === "browser_use" || tool === "computer_use") {
    const tab = tool === "browser_use";
    return {
      title:
        interactionTitle(
          tool,
          text(tab ? record(args.command).type : args.action),
        ) ||
        (tab
          ? t("execution.presentation.operateBrowser")
          : t("execution.presentation.operateComputer")),
      detail: "",
    };
  }
  if (tool === "terminal") {
    const action = text(args.action);
    const terminalKeys: Record<string, MessageKey> = {
      open: "execution.presentation.terminal.open",
      list: "execution.presentation.terminal.list",
      read: "execution.presentation.terminal.read",
      write: "execution.presentation.terminal.write",
      interrupt: "execution.presentation.terminal.interrupt",
      resize: "execution.presentation.terminal.resize",
      close: "execution.presentation.terminal.close",
    };
    const title = t(
      terminalKeys[action] ?? "execution.presentation.terminal.default",
    );
    return {
      title,
      detail: short(text(action === "open" ? args.cwd : args.terminal_id)),
    };
  }
  if (tool === "read") {
    const ref = record(args.ref);
    const select = record(args.select);
    if (ref.source === "host:morphz-apps")
      return {
        title: t("execution.presentation.read.appSource"),
        detail: args.cursor ? t("execution.presentation.reader.continue") : "",
      };
    if (ref.source === "host:morphz-files")
      return {
        title:
          args.view === "entries"
            ? t("execution.presentation.read.listDir")
            : t("execution.presentation.read.file"),
        detail: short(text(select.entry)),
      };
    if (ref.source === "host:morphz-objects") {
      const artifactId = text(ref.id);
      const revision = ref.revision ? Number(ref.revision) : undefined;
      const artifact = state.artifacts.find((item) => item.id === artifactId);
      const version =
        artifact?.versions.find((item) => item.revision === revision) ??
        (artifact?.revision === revision ? artifact : undefined);
      const book =
        version?.content.kind === "publication" ? version.content : undefined;
      const page = typeof select.page === "number" ? select.page : undefined;
      const section =
        text(select.entry) ||
        (page && book ? book.sections[page - 1]?.id : undefined);
      const entries =
        args.view === "entries" ||
        (book && (!args.view || args.view === "auto") && !section && !page);
      if (entries || section || book)
        return readerPresentation(
          {
            action: entries ? "entries" : "section",
            artifactId,
            revision,
            sectionId:
              section ??
              (page
                ? t("execution.presentation.reader.sectionNumber", { page })
                : undefined),
            offset: select.offset,
            limit: select.limit,
            cursor: args.cursor,
          },
          state,
        );
      return {
        title:
          args.view === "rows" || version?.content.kind === "interactive"
            ? t("execution.presentation.read.table")
            : t("execution.presentation.read.library"),
        detail: short(
          [
            version?.title,
            page ? t("execution.presentation.reader.pageNumber", { page }) : "",
            args.cursor ? t("execution.presentation.reader.continue") : "",
          ]
            .filter(Boolean)
            .join(" · "),
        ),
      };
    }
  }
  if (!isObjectToolName(tool)) {
    const toolKeys: Record<string, MessageKey> = {
      read: "execution.presentation.read.file",
      read_file: "execution.presentation.read.file",
      write: "execution.presentation.tool.writeFile",
      write_file: "execution.presentation.tool.writeFile",
      edit: "execution.presentation.tool.editFile",
      grep: "execution.presentation.tool.grep",
      search: "execution.presentation.tool.search",
      exec: "execution.presentation.tool.exec",
      exec_command: "execution.presentation.tool.exec",
      "exec/background": "execution.presentation.tool.execBackground",
      kill_task: "execution.presentation.tool.killTask",
      wait_task: "execution.presentation.tool.waitTask",
      list: "execution.presentation.read.listDir",
      ls: "execution.presentation.read.listDir",
      fetch: "execution.presentation.tool.fetch",
    };
    const title = toolKeys[tool] ? t(toolKeys[tool]!) : tool;
    // Shell command bodies can contain secrets. Keep them in explicit technical
    // details instead of copying them into a always-visible summary.
    const detail = /exec|shell|command/.test(tool)
      ? text(args.cwd)
      : text(args.path ?? args.file_path ?? args.query);
    return { title, detail: short(detail) };
  }
  const action = text(args.action);
  if (action === "operations") {
    const operation = record(args.operations);
    const id = text(operation.operationId);
    if (operation.action === "list")
      return {
        title: t("execution.presentation.ops.list"),
        detail: short(
          [text(operation.domain), text(operation.query)]
            .filter(Boolean)
            .join(" · "),
        ),
      };
    if (operation.action === "describe")
      return { title: t("execution.presentation.ops.describe"), detail: id };
    const command =
      operation.action === "invoke"
        ? operationRequest(id, record(operation.parameters))
        : null;
    return command
      ? executionPresentation(tool, command, state)
      : {
          title: id || t("execution.presentation.ops.unspecified"),
          detail: "",
        };
  }
  if (action === "reader")
    return readerPresentation(record(args.reader), state);
  if (action === "reader-import") {
    const source = record(record(args.readerImport).source);
    return {
      title: t("execution.presentation.reader.import"),
      detail: short(text(source.path) || text(source.assetId)),
    };
  }
  if (action === "script") {
    const script = record(args.script),
      command = record(script.command);
    const name = text(script.action);
    const production = state.scriptProductions.find(
      (p) => p.id === (command.productionId ?? script.productionId),
    );
    const item = production?.items.find(
      (i) => i.id === (command.itemId ?? command.targetId ?? script.itemId),
    );
    const kind =
      scriptKindLabels[command.kind as keyof typeof scriptKindLabels] ??
      t("execution.presentation.script.itemFallback");
    const verb = name === "command" ? text(command.action) : name;
    const scriptTitleKeys: Record<string, MessageKey> = {
      list: "execution.presentation.script.list",
      "read-production": "execution.presentation.script.readProduction",
      "read-item": "execution.presentation.script.readItem",
      "read-source": "execution.presentation.script.readSource",
      "read-generation": "execution.presentation.script.readGeneration",
      "read-workflow": "execution.presentation.script.readWorkflow",
      "prepare-workflow": "execution.presentation.script.prepareWorkflow",
      "submit-workflow": "execution.presentation.script.submitWorkflow",
      "list-candidates": "execution.presentation.script.listCandidates",
      "read-candidate": "execution.presentation.script.readCandidate",
      "read-results": "execution.presentation.script.readResults",
      "read-result": "execution.presentation.script.readResult",
      issues: "execution.presentation.script.issues",
      impact: "execution.presentation.script.impact",
      "create-production": "execution.presentation.script.createProduction",
      "revise-item": "execution.presentation.script.reviseItem",
      "restore-item": "execution.presentation.script.restoreItem",
      "submit-candidate": "execution.presentation.script.submitCandidate",
      "add-review": "execution.presentation.script.addReview",
    };
    const title =
      verb === "create-item"
        ? t("execution.presentation.script.createItem", { kind })
        : scriptTitleKeys[verb]
          ? t(scriptTitleKeys[verb]!)
          : t("execution.presentation.script.fallback", {
              verb: verb || t("execution.presentation.script.defaultVerb"),
            });
    const target =
      text(command.title) ||
      text(record(command.draft).title) ||
      (item && currentScriptDraft(item).title) ||
      production?.title;
    const detail = target
      ? [
          production?.title && production.title !== target
            ? production.title
            : "",
          target,
        ]
          .filter(Boolean)
          .join(" / ")
      : name === "list"
        ? t("execution.presentation.script.currentWorkspace")
        : "";
    return { title, detail: short(detail) };
  }
  const labelKeys: Record<string, MessageKey> = {
    "read-input": "execution.presentation.action.readInput",
    "connection-status": "execution.presentation.action.connectionStatus",
    list: "execution.presentation.action.list",
    search: "execution.presentation.action.search",
    "create-document": "execution.presentation.action.createDocument",
    "revise-document": "execution.presentation.action.reviseDocument",
    "create-interactive": "execution.presentation.action.createInteractive",
    "revise-interactive": "execution.presentation.action.reviseInteractive",
    "create-task": "execution.presentation.action.createTask",
    "revise-task": "execution.presentation.action.reviseTask",
    "list-tasks": "execution.presentation.action.listTasks",
    "reorder-tasks": "execution.presentation.action.reorderTasks",
    "arrange-task": "execution.presentation.action.arrangeTask",
    "start-task": "execution.presentation.action.startTask",
    "cancel-task": "execution.presentation.action.cancelTask",
    "task-status": "execution.presentation.action.taskStatus",
    "control-task": "execution.presentation.action.controlTask",
    "finish-task": "execution.presentation.action.finishTask",
    "organize-content": "execution.presentation.action.organizeContent",
    "archive-content": "execution.presentation.action.archiveContent",
    "unarchive-content": "execution.presentation.action.unarchiveContent",
    "pin-content": "execution.presentation.action.pinContent",
    "star-content": "execution.presentation.action.starContent",
    "storage-candidates": "execution.presentation.action.storageCandidates",
    "content-tags-list": "execution.presentation.action.contentTagsList",
    "content-tags-update": "execution.presentation.action.contentTagsUpdate",
    "attach-reply": "execution.presentation.action.attachReply",
    link: "execution.presentation.action.link",
    "update-relation": "execution.presentation.action.updateRelation",
    unlink: "execution.presentation.action.unlink",
    annotate: "execution.presentation.action.annotate",
    "publish-understanding":
      "execution.presentation.action.publishUnderstanding",
    "list-applications": "execution.presentation.action.listApplications",
    "launch-application": "execution.presentation.action.launchApplication",
    "conversation-search": "execution.presentation.action.conversationSearch",
    relations: "execution.presentation.action.relations",
    "content-graph": "execution.presentation.action.contentGraph",
    "patch-interactive": "execution.presentation.action.patchInteractive",
  };
  const nounKeys: Record<string, MessageKey> = {
    projects: "execution.presentation.noun.projects",
    conversations: "execution.presentation.noun.conversations",
    bookmarks: "execution.presentation.noun.bookmarks",
    browser: "execution.presentation.noun.browser",
    applications: "execution.presentation.noun.applications",
    profile: "execution.presentation.noun.profile",
    cognitive: "execution.presentation.noun.cognitive",
    "work-task": "execution.presentation.noun.workTask",
    collaborators: "execution.presentation.noun.collaborators",
    routines: "execution.presentation.noun.routines",
  };
  const verbKeys: Record<string, MessageKey> = {
    list: "execution.presentation.verb.list",
    overview: "execution.presentation.verb.overview",
    read: "execution.presentation.verb.read",
    create: "execution.presentation.verb.create",
    rename: "execution.presentation.verb.rename",
    archive: "execution.presentation.verb.archive",
    restore: "execution.presentation.verb.restore",
    delete: "execution.presentation.verb.delete",
    update: "execution.presentation.verb.update",
    write: "execution.presentation.verb.write",
    search: "execution.presentation.verb.search",
    open: "execution.presentation.verb.open",
    navigate: "execution.presentation.verb.navigate",
    status: "execution.presentation.verb.status",
    inspect: "execution.presentation.verb.inspect",
    launch: "execution.presentation.verb.launch",
    add: "execution.presentation.verb.add",
    remove: "execution.presentation.verb.remove",
    propose: "execution.presentation.verb.propose",
    describe: "execution.presentation.verb.describe",
    invoke: "execution.presentation.verb.invoke",
    recover: "execution.presentation.verb.recover",
    version: "execution.presentation.verb.version",
    revise: "execution.presentation.verb.revise",
    cancel: "execution.presentation.verb.cancel",
    comment: "execution.presentation.verb.comment",
    deliver: "execution.presentation.verb.deliver",
    complete: "execution.presentation.verb.complete",
    review: "execution.presentation.verb.review",
    order: "execution.presentation.verb.order",
    reorder: "execution.presentation.verb.reorder",
    "reorder-batch": "execution.presentation.verb.reorderBatch",
    start: "execution.presentation.verb.start",
    runs: "execution.presentation.verb.runs",
    responses: "execution.presentation.verb.responses",
    "run-status": "execution.presentation.verb.runStatus",
    stop: "execution.presentation.verb.stop",
    pause: "execution.presentation.verb.pause",
    resume: "execution.presentation.verb.resume",
    wait: "execution.presentation.verb.wait",
    invocations: "execution.presentation.verb.invocations",
    feed: "execution.presentation.verb.feed",
    get: "execution.presentation.verb.get",
    history: "execution.presentation.verb.history",
    run: "execution.presentation.verb.run",
    retry: "execution.presentation.verb.retry",
  };
  const nested = record(
    args.management ??
      args.bookmarks ??
      args.localFile ??
      args.browser ??
      args.applications ??
      args.profile ??
      args.cognitive ??
      args.workTask ??
      args.collaborators ??
      args.routines,
  );
  const nestedAction =
    text(nested.action) ||
    text(nested.operation) ||
    text(record(nested.action).type);
  const browserTitleKeys: Record<string, MessageKey> = {
    snapshot: "execution.presentation.browser.snapshot",
    fill: "execution.presentation.browser.fill",
    click: "execution.presentation.browser.click",
  };
  const browserTitle = browserTitleKeys[nestedAction]
    ? t(browserTitleKeys[nestedAction]!)
    : nested.requestId
      ? t("execution.presentation.browser.readResult")
      : t("execution.presentation.browser.viewAuthorized");
  const title = labelKeys[action]
    ? t(labelKeys[action]!)
    : action === "browser"
      ? browserTitle
      : nounKeys[action]
        ? t("execution.presentation.verbNoun", {
            verb: t(
              verbKeys[nestedAction] ?? "execution.presentation.verb.default",
            ),
            noun: t(nounKeys[action]!),
          })
        : action || tool;
  const artifact = state.artifacts.find(
    (a) =>
      a.id ===
      (args.artifactId ??
        args.taskId ??
        nested.artifactId ??
        record(args.content).id),
  );
  const production = state.scriptProductions.find(
    (p) =>
      record(args.content).kind === "script" &&
      p.id === record(args.content).id,
  );
  const detail =
    text(args.title ?? nested.title) ||
    production?.title ||
    artifact?.title ||
    text(
      args.query ??
        args.path ??
        nested.path ??
        nested.query ??
        nested.operationId ??
        nested.applicationId ??
        nested.taskId ??
        nested.conversationId ??
        nested.projectId,
    );
  return { title, detail: short(detail) };
}

/** Read only a verified response envelope; an invocation succeeding does not
 * mean a domain operation returned ok, and a candidate is not an accepted draft. */
export function executionResultSummary(value: string): string | null {
  try {
    const result = record(JSON.parse(value));
    if (result.ok === false)
      return text(result.error) || t("execution.presentation.result.failed");
    if (result.ok !== true) return null;
    if (Array.isArray(result.productions))
      return t("execution.presentation.result.productions", {
        total:
          typeof result.total === "number"
            ? result.total
            : result.productions.length,
        more: result.hasMore
          ? t("execution.presentation.result.productionsMore")
          : "",
      });
    if (result.receipt && text(record(result.receipt).entityId))
      return t("execution.presentation.result.saved");
    if (Array.isArray(result.items))
      return t("execution.presentation.result.items", {
        count: result.items.length,
      });
    return null;
  } catch {
    return null;
  }
}

/** Streaming parameter generation is not a completed execution. Keep the
 * live protocol's compatibility labels and incomplete-JSON fallback distinct. */
export function liveToolPresentation(
  tool: NonNullable<LiveMessage["tool"]>,
  state: Workspace,
): Readonly<{
  title: string;
  detail: string | undefined;
  statusLabel: string;
}> {
  let presentation;
  try {
    presentation = executionPresentation(
      tool.name,
      JSON.parse(tool.arguments),
      state,
    );
  } catch {
    /* Streaming arguments may be incomplete. */
  }
  const statusKeys: Record<string, MessageKey> = {
    generating: "execution.presentation.live.generating",
    pending: "execution.presentation.live.pending",
    running: "execution.presentation.live.running",
    queued: "execution.presentation.live.queued",
    waiting_approval: "execution.presentation.live.waitingApproval",
    approval_required: "execution.presentation.live.waitingApproval",
    success: "execution.presentation.live.completed",
    succeeded: "execution.presentation.live.completed",
    completed: "execution.presentation.live.completed",
    failed: "execution.presentation.live.failed",
    error: "execution.presentation.live.failed",
    cancelled: "execution.presentation.live.cancelled",
  };
  const status = statusKeys[tool.status]
    ? t(statusKeys[tool.status]!)
    : tool.status;
  return {
    title:
      presentation?.title ??
      tool.name ??
      t("execution.presentation.live.toolFallback"),
    detail: presentation?.detail,
    statusLabel: status,
  };
}

/** A persisted stop request takes precedence only while its Job is active;
 * terminal outcomes and the snapshot's approval/lost labels stay authoritative. */
export function executionSnapshotJobPresentation(
  job: ExecutionSnapshot["jobs"][number],
  state: Workspace,
): Readonly<{
  title: string;
  detail: string;
  result: string | null;
  statusLabel: string;
}> {
  const presentation = executionJobPresentation(job, state);
  return {
    ...presentation,
    statusLabel:
      job.cancel_requested_at &&
      ["queued", "waiting_approval", "running"].includes(job.status)
        ? t("execution.presentation.job.stopping")
        : jobStatusLabel[job.status],
  };
}
