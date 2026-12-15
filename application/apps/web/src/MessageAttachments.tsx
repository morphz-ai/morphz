import {
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type RefObject,
} from "react";
import { createPortal, flushSync } from "react-dom";
import {
  AppWindow,
  BookMarked,
  CloudUpload,
  FilePenLine,
  Film,
  FolderOpen,
  ListChecks,
  Layers,
  Link2,
  LoaderCircle,
  Monitor,
  Paperclip,
  Plus,
  SquareBottomDashedScissors,
  Upload,
  X,
} from "lucide-react";
import { ComposerOptions } from "./ComposerOptions.js";
import { ComposerCreationMenu } from "./ComposerCreationMenu.js";
import {
  builtinCreationIntents,
  type CognitiveCreationChoice,
} from "./composer-creation-model.js";
import type { InputIntent } from "../../../packages/core/src/input-intent.js";
import { AttachmentPreview } from "./AttachmentPreview.js";
import { MessageFileLabel } from "./MessageFileLabel.js";
import { restoreInputToolFocus } from "./input-tool-focus.js";
import type { InputAttachment } from "../../../packages/core/src/model.js";
import type { WorkspaceClient } from "./client.js";
import { messageAttachmentSizeIssue } from "../../../packages/core/src/message-attachment-policy.js";
import { Button } from "./components/ui/index.js";
import { composerFileLimit } from "../../../packages/core/src/execution-files.js";

type Destination = "attachment" | "local";
type DropHint = {
  composer: HTMLElement | null;
  panel: HTMLElement;
  contentHeight: number;
  over: Destination;
};

export type ComposerFileDrop = {
  references: {
    key: string;
    name: string;
    directory?: boolean;
    remove(): void;
    upload?(): Promise<void>;
  }[];
  localSource: "browser" | "desktop";
  isTransientLocalFile?: (file: File) => boolean;
  addLocal?: (files: File[], directories: DataTransferItem[]) => Promise<void>;
  acceptsDirectories?: boolean;
  selectBrowserWorkspace?: () => void;
  mountBrowserDirectory?: () => Promise<void>;
};

export function partitionLocalDropFiles(
  files: readonly File[],
  isTransient?: (file: File) => boolean,
): { persistent: File[]; transient: File[] } {
  if (!isTransient) return { persistent: [...files], transient: [] };
  const persistent: File[] = [];
  const transient: File[] = [];
  for (const file of files) {
    if (isTransient(file)) transient.push(file);
    else persistent.push(file);
  }
  return { persistent, transient };
}

/** Resources belong to the draft, not the content catalogue. */
export function MessageAttachments({
  client,
  attachments,
  disabled,
  allowAdd = true,
  onChange,
  onError,
  onBusy,
  previewTarget,
  inputRef,
  contentRef,
  onFileDrop,
  variant = "tool",
  capture,
  creation,
  association,
  libraryReference,
  fileDrop,
}: {
  previewTarget: HTMLElement | null;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  contentRef?: RefObject<HTMLElement | null>;
  onFileDrop?(): void;
  client: WorkspaceClient;
  attachments: InputAttachment[];
  disabled: boolean;
  allowAdd?: boolean;
  onChange(value: (previous: InputAttachment[]) => InputAttachment[]): void;
  onError(message: string): void;
  onBusy(busy: boolean): void;
  variant?: "tool" | "menu" | "drop";
  capture?: {
    disabled?: boolean;
    title?: string;
    onSelect(hideWindow: boolean): void;
  };
  creation?: {
    disabled?: boolean;
    builtinDisabled?: boolean;
    cognitiveDisabled?(choice: CognitiveCreationChoice): boolean;
    disabledReason?: string;
    choices: readonly CognitiveCreationChoice[];
    onBuiltin(intent: InputIntent): void;
    onCognitive(choice: CognitiveCreationChoice): void;
  };
  association?: { disabled?: boolean; onRestore(): void };
  libraryReference?: { disabled?: boolean; onSelect(): void };
  fileDrop?: ComposerFileDrop;
}) {
  const file = useRef<HTMLInputElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const adding = useRef(false);
  const [busy, setBusy] = useState(false);
  const [selecting, setSelecting] = useState(false);
  const [dropHint, setDropHint] = useState<DropHint>();
  const [uploadingKey, setUploadingKey] = useState<string>();
  const pickerDestination = useRef<Destination>("attachment");
  const referenceCount = fileDrop?.references.length ?? 0;
  function finishSelection(restoreFocus = false) {
    setSelecting(false);
    onBusy(false);
    if (restoreFocus) restoreInputToolFocus(trigger.current);
  }
  useEffect(() => {
    const element = file.current;
    const cancel = () => finishSelection(true);
    element?.addEventListener("cancel", cancel);
    return () => element?.removeEventListener("cancel", cancel);
  }, [allowAdd, onBusy]);
  async function addFiles(
    files: File[],
    fromPicker = false,
    destination: Destination = "attachment",
    directories: DataTransferItem[] = [],
  ) {
    const origin = fromPicker ? trigger.current : null;
    if (!files.length && !directories.length) {
      finishSelection(fromPicker);
      return;
    }
    if (adding.current || (disabled && !selecting)) {
      onError("正在处理输入，请稍后再添加附件。");
      return;
    }
    if (
      attachments.length + referenceCount + files.length + directories.length >
      composerFileLimit
    ) {
      finishSelection(fromPicker);
      onError("一条消息最多附加 8 个文件或文件夹。");
      return;
    }
    adding.current = true;
    setBusy(true);
    onBusy(true);
    onError("");
    const added: InputAttachment[] = [];
    const errors: string[] = [];
    try {
      let filesToUpload: readonly File[] = files;
      let localAfterUpload:
        | { files: File[]; directories: DataTransferItem[] }
        | null = null;
      if (destination === "local") {
        if (!fileDrop?.addLocal) throw new Error("当前无法添加本地文件。");
        const { persistent, transient } = partitionLocalDropFiles(
          files,
          fileDrop.isTransientLocalFile,
        );
        if (!transient.length) {
          await fileDrop.addLocal(files, directories);
          return;
        }
        // System temporary drops (e.g. macOS screencaptureui) live under
        // TCC-protected / short-lived TemporaryItems and cannot be read later
        // by agent tools, so immediately persist them as message attachments.
        filesToUpload = transient;
        if (persistent.length || directories.length) {
          localAfterUpload = { files: persistent, directories };
        }
      }
      const generation = client.boot?.csrfToken;
      for (const value of filesToUpload) {
        try {
          const sizeIssue = messageAttachmentSizeIssue(value);
          if (sizeIssue) throw new Error(sizeIssue);
          const { assetId, mime } = await client.uploadAttachment(
            value,
            generation,
          );
          added.push({ assetId, mime, name: value.name.slice(0, 180) });
        } catch (error) {
          errors.push(
            `${value.name}：${error instanceof Error ? error.message : "添加失败，请重试。"}`,
          );
        }
      }
      if (localAfterUpload && fileDrop?.addLocal) {
        await fileDrop.addLocal(
          localAfterUpload.files,
          localAfterUpload.directories,
        );
      }
    } catch (error) {
      errors.push(
        error instanceof Error ? error.message : "添加文件失败，请重试。",
      );
    } finally {
      // These callbacks belong to the originating draft, even if the user has
      // navigated elsewhere while a file was uploading.
      if (added.length) onChange((previous) => [...previous, ...added]);
      if (errors.length) onError(errors.join("\n"));
      adding.current = false;
      setBusy(false);
      onBusy(false);
      if (fromPicker) restoreInputToolFocus(origin);
    }
  }
  useEffect(() => {
    const input = inputRef.current;
    function paste(event: ClipboardEvent) {
      const data = event.clipboardData;
      if (!data) return;
      // Read only the files supplied by this paste gesture, before the event's
      // data store expires. Never poll the clipboard or resolve pasted paths.
      const files = Array.from(data.files);
      if (!files.length) return; // Keep native text insertion and undo intact.
      event.preventDefault();
      if (!allowAdd) {
        onError("当前输入不支持附件。");
        return;
      }
      void addFiles(files);
    }
    input?.addEventListener("paste", paste);
    return () => input?.removeEventListener("paste", paste);
  });
  const dropEnabled = useEffectEvent(() =>
    Boolean(allowAdd && !disabled && !adding.current && !selecting),
  );
  const consumeDrop = useEffectEvent(
    (
      files: File[],
      destination: Destination,
      directories: DataTransferItem[],
    ) => {
      onFileDrop?.();
      void addFiles(files, false, destination, directories);
    },
  );
  const explainDropFailure = useEffectEvent((message: string) =>
    onError(message),
  );
  const explainUnavailableDrop = useEffectEvent(() =>
    onError(
      !client.online
        ? "应用连接已断开，请在连接恢复后重试。"
        : allowAdd
          ? "正在处理输入，请稍后再添加文件。"
          : "当前输入无法添加文件。",
    ),
  );
  const hasLocalDestination = Boolean(fileDrop?.addLocal);
  const cloud = Boolean(client.boot?.capabilities.cloudWorkspaceProjection);
  const attachmentLabel = cloud ? "上传到云端" : "上传到会话";
  const localLabel = "访问本地文件";
  const desktopFile = fileDrop?.localSource === "desktop";
  const acceptsDirectories = Boolean(fileDrop?.acceptsDirectories);
  const LocalIcon = desktopFile ? Monitor : AppWindow;
  const AttachmentIcon = cloud ? CloudUpload : Upload;
  const localDetail = desktopFile
    ? cloud
      ? "只添加本机路径，不上传内容"
      : "不上传文件，文件夹仅供本次任务读写"
    : acceptsDirectories
      ? "文件暂存在浏览器，文件夹按需读取"
      : "文件仅暂存在当前浏览器";
  const attachmentDetail = "完整文件将保存为消息附件";
  useEffect(() => {
    const input = inputRef.current;
    const composer = input?.closest<HTMLElement>(".composer") ?? input;
    const panel = hasLocalDestination
      ? (composer ?? contentRef?.current)?.closest<HTMLElement>(
          ".primary-panel",
        )
      : null;
    const surface = panel ?? composer;
    if (!surface) return;
    let hovered: EventTarget | null = null;
    const clear = () => {
      hovered = null;
      if (composer) delete composer.dataset.fileDrop;
      setDropHint(undefined);
    };
    const hasFiles = (event: DragEvent) =>
      !!event.dataTransfer &&
      (Array.from(event.dataTransfer.types).includes("Files") ||
        Array.from(event.dataTransfer.items).some(
          (item) => item.kind === "file",
        ));
    function hasLibraryDropZone() {
      return Boolean(panel?.querySelector('[data-library-dropzone="true"]'));
    }
    function destination(event: DragEvent): Destination {
      return hasLocalDestination && composer?.contains(event.target as Node)
        ? "local"
        : "attachment";
    }
    function indicate(event: DragEvent) {
      if (!hasFiles(event)) {
        clear();
        return;
      }
      const inComposer = Boolean(composer?.contains(event.target as Node));
      const libraryZone = hasLibraryDropZone();
      if (libraryZone && !inComposer) {
        clear();
        return;
      }
      event.preventDefault();
      const available = dropEnabled();
      event.dataTransfer!.dropEffect = available ? "copy" : "none";
      if (!available) {
        clear();
        return;
      }
      hovered = event.target;
      if (composer) composer.dataset.fileDrop = panel ? "choose" : "ready";
      if (panel) {
        const over = destination(event);
        const bounds = panel.getBoundingClientRect();
        const contentHeight = libraryZone
          ? 0
          : composer && bounds.height
            ? Math.round(
                ((composer.getBoundingClientRect().top - bounds.top) /
                  bounds.height) *
                  panel.offsetHeight,
              )
            : panel.offsetHeight;
        setDropHint((previous) =>
          previous?.over === over &&
          previous.composer === composer &&
          previous.contentHeight === contentHeight
            ? previous
            : { composer, panel, contentHeight, over },
        );
      }
    }
    const leave = (event: DragEvent) => {
      if (
        event.relatedTarget instanceof Node &&
        surface.contains(event.relatedTarget)
      )
        return;
      if (
        event.relatedTarget ||
        event.target === hovered ||
        event.target === surface
      )
        clear();
    };
    const drop = (event: DragEvent) => {
      if (!hasFiles(event)) return;
      if (hasLibraryDropZone() && !composer?.contains(event.target as Node)) {
        clear();
        return;
      }
      event.preventDefault();
      const intent = destination(event);
      clear();
      if (!dropEnabled()) {
        explainUnavailableDrop();
        return;
      }
      const data = event.dataTransfer!;
      const items = Array.from(data.items).filter(
        (item) => item.kind === "file",
      );
      if (items.length > composerFileLimit) {
        explainDropFailure("一条消息最多附加 8 个文件或文件夹。");
        return;
      }
      const directories = items.filter(
        (item) => item.webkitGetAsEntry?.()?.isDirectory,
      );
      if (directories.length && intent !== "local") {
        explainDropFailure(
          acceptsDirectories
            ? desktopFile && !cloud
              ? "上传附件不支持文件夹。拖到输入框即可授权本次任务读写。"
              : "上传附件不支持文件夹。请将文件夹拖到输入框，供 AI 在本地读取。"
            : "上传附件不支持文件夹，请选择文件。",
        );
        return;
      }
      if (directories.length && !acceptsDirectories) {
        explainDropFailure(
          "当前环境无法直接读取文件夹，请使用已连接的桌面端。",
        );
        return;
      }
      // Electron needs the original File objects, including the directory
      // entries. On the Web, capture the handles during this drop gesture.
      const browserFolders = desktopFile ? [] : directories;
      const files = browserFolders.length
        ? items
            .filter((item) => !directories.includes(item))
            .map((item) => item.getAsFile())
        : Array.from(data.files);
      const selected = files.filter((file): file is File => file !== null);
      if (
        selected.length !== files.length ||
        (directories.length &&
          selected.length + browserFolders.length !== items.length)
      ) {
        explainDropFailure("无法读取拖入的文件或文件夹，请重新拖入。");
        return;
      }
      input?.focus({ preventScroll: true });
      consumeDrop(selected, intent, browserFolders);
    };
    surface.addEventListener("dragenter", indicate);
    surface.addEventListener("dragover", indicate);
    surface.addEventListener("dragleave", leave);
    surface.addEventListener("drop", drop);
    window.addEventListener("blur", clear);
    window.addEventListener("drop", clear);
    return () => {
      clear();
      surface.removeEventListener("dragenter", indicate);
      surface.removeEventListener("dragover", indicate);
      surface.removeEventListener("dragleave", leave);
      surface.removeEventListener("drop", drop);
      window.removeEventListener("blur", clear);
      window.removeEventListener("drop", clear);
    };
  }, [
    contentRef,
    hasLocalDestination,
    inputRef,
    previewTarget,
    desktopFile,
    acceptsDirectories,
  ]);
  function chooseFiles(destination: Destination) {
    pickerDestination.current = destination;
    // Native file pickers blur the window. Suspend collapse before opening.
    flushSync(() => {
      setSelecting(true);
      onBusy(true);
    });
    try {
      file.current?.click();
    } catch (error) {
      finishSelection(true);
      onError(error instanceof Error ? error.message : "无法打开文件选择器。");
    }
  }
  async function uploadLocal(entry: ComposerFileDrop["references"][number]) {
    if (!entry.upload || adding.current || disabled) return;
    adding.current = true;
    setUploadingKey(entry.key);
    onBusy(true);
    onError("");
    try {
      await entry.upload();
    } catch (error) {
      onError(error instanceof Error ? error.message : "上传失败，请重试。");
    } finally {
      adding.current = false;
      setUploadingKey(undefined);
      onBusy(false);
    }
  }
  const fileDisabled =
    disabled ||
    busy ||
    !!uploadingKey ||
    selecting ||
    attachments.length + referenceCount >= composerFileLimit;
  return (
    <>
      {dropHint &&
        dropHint.contentHeight > 24 &&
        createPortal(
          <div
            className="composer-drop-hint composer-drop-hint-content"
            style={{ height: dropHint.contentHeight - 8 }}
            data-current={dropHint.over === "attachment" || undefined}
            data-shallow={dropHint.contentHeight < 180 || undefined}
            aria-hidden="true"
          >
            <div className="composer-drop-caption">
              <span className="composer-drop-icon">
                <AttachmentIcon />
              </span>
              <span className="composer-drop-copy">
                <strong>{attachmentLabel}</strong>
                <small>{attachmentDetail}</small>
              </span>
            </div>
          </div>,
          dropHint.panel,
        )}
      {dropHint?.composer &&
        createPortal(
          <div
            className="composer-drop-hint composer-drop-hint-local"
            data-current={dropHint.over === "local" || undefined}
            aria-hidden="true"
          >
            <div className="composer-drop-caption">
              <span className="composer-drop-icon">
                <LocalIcon />
              </span>
              <span className="composer-drop-copy">
                <strong>
                  {acceptsDirectories
                    ? "访问本地文件或文件夹"
                    : localLabel}
                </strong>
                <small>{localDetail}</small>
              </span>
            </div>
          </div>,
          dropHint.composer,
        )}
      {previewTarget &&
        (attachments.length > 0 || referenceCount > 0 || busy) &&
        createPortal(
          <div className="message-attachments" aria-label="消息附件">
            {fileDrop?.references.map((entry) => (
              <div
                className="message-attachment message-file-chip"
                key={entry.key}
              >
                <MessageFileLabel
                  name={entry.name}
                  kind={entry.directory ? "folder" : "file"}
                />
                {entry.upload && (
                  <Button
                    unstyled
                    className="composer-file-upload"
                    disabled={disabled || busy || !!uploadingKey}
                    aria-label={`转为附件 ${entry.name}`}
                    title={
                      cloud ? "上传到云端并转为附件" : "上传到会话并转为附件"
                    }
                    onClick={() => {
                      inputRef.current?.focus({ preventScroll: true });
                      void uploadLocal(entry);
                    }}
                  >
                    {uploadingKey === entry.key ? (
                      <LoaderCircle className="spin" aria-hidden="true" />
                    ) : (
                      <Upload aria-hidden="true" />
                    )}
                  </Button>
                )}
                <Button
                  unstyled
                  className="remove-attachment"
                  disabled={disabled || busy || !!uploadingKey}
                  aria-label={
                    (entry.directory ? "移除文件夹 " : "移除文件 ") + entry.name
                  }
                  onClick={entry.remove}
                >
                  <X />
                </Button>
              </div>
            ))}
            {attachments.map((a, index) => (
              <div className="message-attachment" key={a.assetId + index}>
                <AttachmentPreview attachment={a} />
                <Button
                  unstyled
                  className="remove-attachment"
                  disabled={disabled || busy}
                  aria-label={`移除附件 ${a.name}`}
                  onClick={() => {
                    // This focused button is about to unmount. Keep the
                    // user's next keystroke in the same, unsent draft.
                    inputRef.current?.focus({ preventScroll: true });
                    onChange((previous) =>
                      previous.filter((_, i) => i !== index),
                    );
                  }}
                >
                  <X />
                </Button>
              </div>
            ))}
            {busy && (
              <span
                className="muted text-xs inline-flex items-center gap-1 px-1.5"
                role="status"
              >
                <LoaderCircle size={12} className="spin" aria-hidden="true" />
                正在添加文件…
              </span>
            )}
          </div>,
          previewTarget,
        )}
      {allowAdd && variant === "menu" && (
        <ComposerOptions
          align="start"
          label={creation ? "新建或添加" : "添加输入内容"}
          menuLabel={creation ? "新建与添加" : "添加到这条消息"}
          mobileSheet={Boolean(creation)}
          triggerIcon={<Plus />}
          triggerClassName="icon-button composer-add"
          triggerRef={trigger}
          menuClassName="composer-add-menu"
          options={[]}
          content={(close) => (
            <ComposerCreationMenu
              onClose={close}
              primary={
                creation
                  ? builtinCreationIntents.map((intent) => ({
                      key: intent.intent,
                      label: intent.label,
                      application: intent.application,
                      icon:
                        intent.intent === "script" ? (
                          <Film />
                        ) : intent.intent === "task" ? (
                          <ListChecks />
                        ) : (
                          <FilePenLine />
                        ),
                      disabled:
                        disabled ||
                        creation.disabled ||
                        creation.builtinDisabled,
                      title:
                        creation.disabled || creation.builtinDisabled
                          ? creation.disabledReason
                          : undefined,
                      onSelect: () => creation.onBuiltin(intent.intent),
                    }))
                  : []
              }
              additional={(creation?.choices ?? []).map((choice) => ({
                key: choice.key,
                label: choice.intent.label,
                application: `${choice.application} · ${choice.connectionLabel}`,
                icon: <Layers />,
                disabled:
                  disabled ||
                  creation?.disabled ||
                  creation?.cognitiveDisabled?.(choice),
                title:
                  creation?.disabled || creation?.cognitiveDisabled?.(choice)
                    ? creation.disabledReason
                    : `${choice.intent.label} · ${choice.application} · 数据连接：${choice.connectionLabel} · ${choice.target.connectionId}`,
                onSelect: () => creation?.onCognitive(choice),
              }))}
              attachments={
                <>
                  {association && (
                    <Button
                      unstyled
                      className="composer-creation-attachment"
                      disabled={disabled || association.disabled}
                      onClick={() => {
                        close();
                        association.onRestore();
                      }}
                    >
                      <Link2 />
                      <span>关联当前页面</span>
                    </Button>
                  )}
                  {libraryReference && (
                    <Button
                      unstyled
                      className="composer-creation-attachment composer-file-destination"
                      aria-label="引用资料"
                      disabled={disabled || libraryReference.disabled}
                      onClick={() => {
                        close();
                        libraryReference.onSelect();
                      }}
                    >
                      <BookMarked />
                      <span>引用资料</span>
                      <small>关联已有文档或文件</small>
                    </Button>
                  )}
                  {capture && (
                    <Button
                      unstyled
                      className="composer-capture-action composer-creation-attachment"
                      aria-label="截图输入"
                      title={capture.title}
                      disabled={capture.disabled}
                      onClick={(event) => {
                        // Move focus to the persistent + before the capture panel opens.
                        trigger.current?.focus({ preventScroll: true });
                        close();
                        capture.onSelect(event.altKey);
                      }}
                    >
                      <SquareBottomDashedScissors />
                      <span>截图</span>
                    </Button>
                  )}
                  {fileDrop?.addLocal && (
                    <Button
                      unstyled
                      className="composer-creation-attachment composer-file-destination"
                      aria-label={localLabel}
                      aria-description={localDetail}
                      disabled={fileDisabled}
                      onClick={() => {
                        close();
                        chooseFiles("local");
                      }}
                    >
                      <LocalIcon />
                      <span>{localLabel}</span>
                      <small>
                        {desktopFile ? "引用本机路径" : "暂存到浏览器"}
                      </small>
                    </Button>
                  )}
                  <Button
                    unstyled
                    className="composer-creation-attachment composer-file-destination"
                    aria-label={attachmentLabel}
                    aria-description={attachmentDetail}
                    disabled={fileDisabled}
                    onClick={() => {
                      close();
                      chooseFiles("attachment");
                    }}
                  >
                    <AttachmentIcon />
                    <span>{attachmentLabel}</span>
                    <small>作为消息附件</small>
                  </Button>
                  {fileDrop?.selectBrowserWorkspace && (
                    <Button
                      unstyled
                      className="composer-creation-attachment"
                      disabled={fileDisabled}
                      onClick={() => {
                        close();
                        fileDrop.selectBrowserWorkspace!();
                      }}
                    >
                      <FolderOpen /> <span>使用浏览器工作区</span>
                    </Button>
                  )}
                  {fileDrop?.mountBrowserDirectory && (
                    <Button
                      unstyled
                      className="composer-creation-attachment"
                      disabled={fileDisabled}
                      onClick={() => {
                        close();
                        void fileDrop.mountBrowserDirectory!().catch(
                          (error) => {
                            if (
                              error instanceof DOMException &&
                              error.name === "AbortError"
                            )
                              return;
                            onError(
                              error instanceof Error
                                ? error.message
                                : "无法连接本机文件夹。",
                            );
                          },
                        );
                      }}
                    >
                      <FolderOpen /> <span>连接本机文件夹</span>
                    </Button>
                  )}
                </>
              }
            />
          )}
        />
      )}
      {allowAdd && variant === "tool" && (
        <Button
          unstyled
          ref={trigger}
          className="icon-button"
          aria-label={hasLocalDestination ? localLabel : attachmentLabel}
          disabled={fileDisabled}
          title={
            selecting
              ? "正在选择文件…"
              : busy
                ? "正在添加…"
                : hasLocalDestination
                  ? localDetail
                  : attachmentDetail
          }
          onClick={() =>
            chooseFiles(hasLocalDestination ? "local" : "attachment")
          }
        >
          <Paperclip />
        </Button>
      )}
      {allowAdd && variant !== "drop" && (
        <input
          className="hidden-file"
          aria-label="消息附件文件"
          type="file"
          ref={file}
          multiple
          onChange={(e) => {
            const files = Array.from(e.target.files ?? []);
            e.target.value = "";
            const fromPicker = selecting;
            setSelecting(false);
            const destination = pickerDestination.current;
            pickerDestination.current = "attachment";
            void addFiles(files, fromPicker, destination);
          }}
        />
      )}
    </>
  );
}
