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
import { t, useLocale } from "./i18n/index.js";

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
  useLocale();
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
      onError(t("common.messageAttachments.busyAdding"));
      return;
    }
    if (
      attachments.length + referenceCount + files.length + directories.length >
      composerFileLimit
    ) {
      finishSelection(fromPicker);
      onError(t("common.messageAttachments.tooManyFiles"));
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
        if (!fileDrop?.addLocal)
          throw new Error(t("common.messageAttachments.localUnsupported"));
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
            t("common.messageAttachments.itemFailed", {
              name: value.name,
              message:
                error instanceof Error
                  ? error.message
                  : t("common.messageAttachments.addFailed"),
            }),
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
        error instanceof Error
          ? error.message
          : t("common.messageAttachments.addFilesFailed"),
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
        onError(t("common.messageAttachments.pasteUnsupported"));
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
        ? t("common.messageAttachments.offline")
        : allowAdd
          ? t("common.messageAttachments.busyAddingFiles")
          : t("common.messageAttachments.cannotAddFiles"),
    ),
  );
  const hasLocalDestination = Boolean(fileDrop?.addLocal);
  const cloud = Boolean(client.boot?.capabilities.cloudWorkspaceProjection);
  const attachmentLabel = cloud
    ? t("common.messageAttachments.uploadToCloud")
    : t("common.messageAttachments.uploadToSession");
  const localLabel = t("common.messageAttachments.accessLocal");
  const desktopFile = fileDrop?.localSource === "desktop";
  const acceptsDirectories = Boolean(fileDrop?.acceptsDirectories);
  const LocalIcon = desktopFile ? Monitor : AppWindow;
  const AttachmentIcon = cloud ? CloudUpload : Upload;
  const localDetail = desktopFile
    ? cloud
      ? t("common.messageAttachments.localDetailDesktopCloud")
      : t("common.messageAttachments.localDetailDesktopLocal")
    : acceptsDirectories
      ? t("common.messageAttachments.localDetailBrowserDirs")
      : t("common.messageAttachments.localDetailBrowser");
  const attachmentDetail = t("common.messageAttachments.attachmentDetail");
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
        explainDropFailure(t("common.messageAttachments.tooManyFiles"));
        return;
      }
      const directories = items.filter(
        (item) => item.webkitGetAsEntry?.()?.isDirectory,
      );
      if (directories.length && intent !== "local") {
        explainDropFailure(
          acceptsDirectories
            ? desktopFile && !cloud
              ? t("common.messageAttachments.dirUploadDesktopLocal")
              : t("common.messageAttachments.dirUploadLocalRead")
            : t("common.messageAttachments.dirUploadUnsupported"),
        );
        return;
      }
      if (directories.length && !acceptsDirectories) {
        explainDropFailure(t("common.messageAttachments.dirUnsupported"));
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
        explainDropFailure(t("common.messageAttachments.dropReadFailed"));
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
      onError(
        error instanceof Error
          ? error.message
          : t("common.messageAttachments.pickerFailed"),
      );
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
      onError(
        error instanceof Error
          ? error.message
          : t("common.messageAttachments.uploadFailed"),
      );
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
                    ? t("common.messageAttachments.accessLocalFilesOrDirs")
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
          <div
            className="message-attachments"
            aria-label={t("common.messageAttachments.groupAriaLabel")}
          >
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
                    aria-label={t(
                      "common.messageAttachments.convertToAttachment",
                      { name: entry.name },
                    )}
                    title={
                      cloud
                        ? t("common.messageAttachments.uploadToCloudAndAttach")
                        : t(
                            "common.messageAttachments.uploadToSessionAndAttach",
                          )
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
                    entry.directory
                      ? t("common.messageAttachments.removeFolder", {
                          name: entry.name,
                        })
                      : t("common.messageAttachments.removeFile", {
                          name: entry.name,
                        })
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
                  aria-label={t("common.messageAttachments.removeAttachment", {
                    name: a.name,
                  })}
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
                {t("common.messageAttachments.addingFiles")}
              </span>
            )}
          </div>,
          previewTarget,
        )}
      {allowAdd && variant === "menu" && (
        <ComposerOptions
          align="start"
          label={
            creation
              ? t("common.messageAttachments.createOrAdd")
              : t("common.messageAttachments.addContent")
          }
          menuLabel={
            creation
              ? t("common.messageAttachments.createAndAddMenu")
              : t("common.messageAttachments.addToMessageMenu")
          }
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
                    : t("common.messageAttachments.cognitiveChoiceTitle", {
                        label: choice.intent.label,
                        app: choice.application,
                        connection: choice.connectionLabel,
                        connectionId: choice.target.connectionId,
                      }),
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
                      <span>
                        {t("common.messageAttachments.linkCurrentPage")}
                      </span>
                    </Button>
                  )}
                  {libraryReference && (
                    <Button
                      unstyled
                      className="composer-creation-attachment composer-file-destination"
                      aria-label={t(
                        "common.messageAttachments.referenceLibrary",
                      )}
                      disabled={disabled || libraryReference.disabled}
                      onClick={() => {
                        close();
                        libraryReference.onSelect();
                      }}
                    >
                      <BookMarked />
                      <span>
                        {t("common.messageAttachments.referenceLibrary")}
                      </span>
                      <small>
                        {t("common.messageAttachments.referenceLibraryHint")}
                      </small>
                    </Button>
                  )}
                  {capture && (
                    <Button
                      unstyled
                      className="composer-capture-action composer-creation-attachment"
                      aria-label={t(
                        "common.messageAttachments.captureAriaLabel",
                      )}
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
                      <span>{t("common.messageAttachments.capture")}</span>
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
                        {desktopFile
                          ? t("common.messageAttachments.localShortDesktop")
                          : t("common.messageAttachments.localShortBrowser")}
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
                    <small>{t("common.messageAttachments.attachShort")}</small>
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
                      <FolderOpen />{" "}
                      <span>
                        {t("common.messageAttachments.useBrowserWorkspace")}
                      </span>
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
                                : t(
                                    "common.messageAttachments.connectFolderFailed",
                                  ),
                            );
                          },
                        );
                      }}
                    >
                      <FolderOpen />{" "}
                      <span>
                        {t("common.messageAttachments.connectLocalFolder")}
                      </span>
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
              ? t("common.messageAttachments.selectingFile")
              : busy
                ? t("common.messageAttachments.adding")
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
          aria-label={t("common.messageAttachments.fileInputAriaLabel")}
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
