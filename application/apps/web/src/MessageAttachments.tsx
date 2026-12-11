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
  FilePlus,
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
import { restoreInputToolFocus } from "./input-tool-focus.js";
import type { InputAttachment } from "../../../packages/core/src/model.js";
import type { WorkspaceClient } from "./client.js";
import { messageAttachmentSizeIssue } from "../../../packages/core/src/message-attachment-policy.js";
import { Button } from "./components/ui/index.js";
import { composerFileLimit } from "../../../packages/core/src/execution-files.js";

type Destination = "attachment" | "browser" | "machine";
const dropLabels: Record<Destination, string> = {
  attachment: "上传为附件",
  browser: "在浏览器暂存",
  machine: "使用本机路径",
};

export type ComposerFileDrop = {
  references: { key: string; name: string; label: string; remove(): void }[];
  browser?: (files: File[]) => Promise<void>;
  machine?: () => Promise<((files: File[]) => void) | undefined>;
  selectBrowserWorkspace?: () => void;
  mountBrowserDirectory?: () => Promise<void>;
};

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
  variant = "tool",
  capture,
  creation,
  association,
  fileDrop,
}: {
  previewTarget: HTMLElement | null;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  client: WorkspaceClient;
  attachments: InputAttachment[];
  disabled: boolean;
  allowAdd?: boolean;
  onChange(value: (previous: InputAttachment[]) => InputAttachment[]): void;
  onError(message: string): void;
  onBusy(busy: boolean): void;
  variant?: "tool" | "menu";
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
  fileDrop?: ComposerFileDrop;
}) {
  const file = useRef<HTMLInputElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const adding = useRef(false);
  const [busy, setBusy] = useState(false);
  const [selecting, setSelecting] = useState(false);
  const [dropChoices, setDropChoices] = useState<{
    composer: HTMLElement;
    actions: Destination[];
    over: Destination;
  }>();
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
    useMachine?: (files: File[]) => void,
  ) {
    const origin = fromPicker ? trigger.current : null;
    if (!files.length) {
      finishSelection(fromPicker);
      return;
    }
    if (adding.current || (disabled && !selecting)) {
      onError("正在处理输入，请稍后再添加附件。");
      return;
    }
    if (
      attachments.length + referenceCount + files.length >
      composerFileLimit
    ) {
      finishSelection(fromPicker);
      onError("一条消息最多附加 8 个文件。");
      return;
    }
    adding.current = true;
    setBusy(true);
    onBusy(true);
    onError("");
    const added: InputAttachment[] = [];
    const errors: string[] = [];
    try {
      if (destination === "browser") {
        if (!fileDrop?.browser) throw new Error("浏览器暂存当前不可用。");
        await fileDrop.browser(files);
        return;
      }
      if (destination === "machine") {
        if (!useMachine) throw new Error("本机路径当前不可用。");
        useMachine(files);
        return;
      }
      for (const value of files) {
        try {
          const sizeIssue = messageAttachmentSizeIssue(value);
          if (sizeIssue) throw new Error(sizeIssue);
          const { assetId, mime } = await client.uploadAttachment(value);
          added.push({ assetId, mime, name: value.name.slice(0, 180) });
        } catch (error) {
          errors.push(
            `${value.name}：${error instanceof Error ? error.message : "添加失败，请重试。"}`,
          );
        }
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
    Boolean(allowAdd && !disabled && !adding.current),
  );
  const initialDropActions = useEffectEvent((): Destination[] =>
    fileDrop?.browser ? ["browser", "attachment"] : ["attachment"],
  );
  const probeMachine = useEffectEvent(() => fileDrop?.machine?.());
  const consumeDrop = useEffectEvent(
    (
      files: File[],
      destination: Destination,
      machine?: (files: File[]) => void,
    ) => void addFiles(files, false, destination, machine),
  );
  const explainDropFailure = useEffectEvent((message: string) =>
    onError(message),
  );
  const explainUnavailableDrop = useEffectEvent(() =>
    onError(
      allowAdd ? "正在处理输入，请稍后再添加附件。" : "当前输入无法添加文件。",
    ),
  );
  useEffect(() => {
    const input = inputRef.current;
    const composer = input?.closest<HTMLElement>(".composer") ?? input;
    if (!composer) return;
    let depth = 0;
    let drag = 0;
    let actions: Destination[] = ["attachment"];
    let machine: ((files: File[]) => void) | undefined;
    const hasFiles = (event: DragEvent) =>
      !!event.dataTransfer &&
      (Array.from(event.dataTransfer.types).includes("Files") ||
        Array.from(event.dataTransfer.items).some(
          (item) => item.kind === "file",
        ));
    const clear = () => {
      depth = 0;
      drag++;
      machine = undefined;
      delete composer.dataset.fileDrop;
      setDropChoices(undefined);
    };
    const choice = (event: DragEvent) => {
      const bounds = composer.getBoundingClientRect();
      const section = Math.floor(
        ((event.clientX - bounds.left) / Math.max(1, bounds.width)) *
          actions.length,
      );
      return actions[Math.max(0, Math.min(actions.length - 1, section))]!;
    };
    const indicate = (event: DragEvent) => {
      const over = choice(event);
      composer.dataset.fileDrop = actions.length > 1 ? "choose" : "ready";
      if (actions.length > 1)
        setDropChoices((previous) =>
          previous?.actions === actions && previous.over === over
            ? previous
            : { composer, actions, over },
        );
    };
    const enter = (event: DragEvent) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      depth++;
      if (!dropEnabled() || depth !== 1) return;
      const thisDrag = ++drag;
      actions = initialDropActions();
      indicate(event);
      void probeMachine()
        ?.then((handler) => {
          if (!handler || drag !== thisDrag || !depth) return;
          machine = handler;
          actions = [...actions, "machine"];
          indicate(event);
        })
        .catch(() => undefined);
    };
    const over = (event: DragEvent) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      const available = dropEnabled();
      event.dataTransfer!.dropEffect = available ? "copy" : "none";
      if (available && depth) indicate(event);
    };
    const leave = (event: DragEvent) => {
      if (!hasFiles(event)) return;
      depth = Math.max(0, depth - 1);
      if (!depth) clear();
    };
    const drop = (event: DragEvent) => {
      if (!hasFiles(event)) return; // Text dragging retains native insertion.
      event.preventDefault();
      const destination = depth ? choice(event) : "attachment";
      const useMachine = machine;
      clear();
      if (!dropEnabled()) {
        explainUnavailableDrop();
        return;
      }
      const data = event.dataTransfer!;
      if (
        Array.from(data.items).some(
          (item) => item.webkitGetAsEntry?.()?.isDirectory,
        )
      ) {
        explainDropFailure("请拖入文件，不支持文件夹。");
        return;
      }
      const files = Array.from(data.files); // Capture only this explicit gesture.
      if (!files.length) return;
      input?.focus({ preventScroll: true });
      consumeDrop(files, destination, useMachine);
    };
    composer.addEventListener("dragenter", enter);
    composer.addEventListener("dragover", over);
    composer.addEventListener("dragleave", leave);
    composer.addEventListener("drop", drop);
    window.addEventListener("blur", clear);
    return () => {
      clear();
      composer.removeEventListener("dragenter", enter);
      composer.removeEventListener("dragover", over);
      composer.removeEventListener("dragleave", leave);
      composer.removeEventListener("drop", drop);
      window.removeEventListener("blur", clear);
    };
  }, [inputRef, previewTarget]);
  function chooseFiles(destination: Destination = "attachment") {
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
  const fileDisabled =
    disabled ||
    busy ||
    selecting ||
    attachments.length + referenceCount >= composerFileLimit;
  return (
    <>
      {dropChoices &&
        createPortal(
          <div className="composer-drop-choices" aria-hidden="true">
            {dropChoices.actions.map((action) => (
              <div
                key={action}
                className="composer-drop-zone"
                data-current={dropChoices.over === action || undefined}
              >
                {action === "attachment" ? (
                  <Paperclip />
                ) : action === "browser" ? (
                  <AppWindow />
                ) : (
                  <FolderOpen />
                )}
                <span>{dropLabels[action]}</span>
              </div>
            ))}
          </div>,
          dropChoices.composer,
        )}
      {previewTarget &&
        (attachments.length > 0 || referenceCount > 0 || busy) &&
        createPortal(
          <div className="message-attachments" aria-label="消息附件">
            {fileDrop?.references.map((entry) => (
              <div
                className="message-attachment composer-execution-file"
                key={entry.key}
              >
                <FilePlus aria-hidden="true" />
                <span className="composer-execution-file-label">
                  <span title={entry.name}>{entry.name}</span>
                  <span className="muted">{entry.label}</span>
                </span>
                <Button
                  unstyled
                  className="remove-attachment"
                  disabled={disabled || busy}
                  aria-label={"移除文件 " + entry.name}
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
                正在添加附件…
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
                  {fileDrop?.browser && (
                    <Button
                      unstyled
                      className="composer-creation-attachment"
                      disabled={fileDisabled}
                      onClick={() => {
                        close();
                        chooseFiles("browser");
                      }}
                    >
                      <Monitor /> <span>在浏览器暂存文件</span>
                    </Button>
                  )}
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
                  <Button
                    unstyled
                    className="composer-creation-attachment"
                    aria-label="附加文件"
                    title="附加任意文件到这条消息，不保存为内容库对象"
                    disabled={fileDisabled}
                    onClick={() => {
                      close();
                      chooseFiles();
                    }}
                  >
                    <FilePlus />
                    <span>
                      {selecting
                        ? "正在选择文件…"
                        : busy
                          ? "正在添加…"
                          : "图片或文件"}
                    </span>
                  </Button>
                </>
              }
            />
          )}
        />
      )}
      {allowAdd && variant !== "menu" && (
        <Button
          unstyled
          ref={trigger}
          className="icon-button"
          aria-label="附加文件"
          disabled={fileDisabled}
          title={
            selecting
              ? "正在选择文件…"
              : busy
                ? "正在添加…"
                : "附加文件到这条消息，不保存为内容"
          }
          onClick={() => chooseFiles()}
        >
          <Paperclip />
        </Button>
      )}
      {allowAdd && (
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
