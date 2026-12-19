import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Extension, markInputRule, type Editor } from "@tiptap/core";
import { TaskItem, TaskList } from "@tiptap/extension-list";
import { TableKit } from "@tiptap/extension-table";
import { Placeholder } from "@tiptap/extensions";
import { Markdown } from "@tiptap/markdown";
import { EditorContent, useEditor, useEditorState } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { Code2 } from "lucide-react";
import { Button, Textarea } from "../../components/ui/index.js";
import {
  getMarkdownFormatItems,
  applyMarkdownFormat,
  type MarkdownFormatAction,
} from "./markdown-format.js";
import { t, useLocale } from "../../i18n/index.js";
import {
  GHOST_TEXT_PLUGIN_KEY,
  GhostTextExtension,
  extractProseMirrorPlainMap,
  findQuotePmRange,
  pmPosToPlainOffset,
} from "./rich-markdown-writing.js";

export type RichMarkdownSelectionSnapshot = {
  markdown: string;
  plainText: string;
  selectionStart: number;
  selectionEnd: number;
  pmFrom: number;
  pmTo: number;
  focused: boolean;
  composing: boolean;
  sourceMode: boolean;
};

export interface RichMarkdownEditorHandle {
  focus: (position?: "start" | "end" | "preserve") => void;
  getSnapshot: () => RichMarkdownSelectionSnapshot;
  setGhostText: (ghost: { pos: number; text: string } | null) => void;
  insertTextAtSelection: (text: string) => boolean;
  selectQuoteNear: (quote: string, approxPlainOffset: number) => boolean;
}

const CJK_MARKDOWN_INPUT_RULES = Extension.create({
  name: "cjkMarkdownInputRules",
  addInputRules() {
    const rules = [];
    const boldType = this.editor.schema.marks.bold;
    if (boldType) {
      rules.push(
        markInputRule({
          find: /(?<=\S)(?<!\*)\*\*([^\s*](?:[^*]*[^\s*])?)\*\*$/,
          type: boldType,
        }),
      );
    }
    const strikeType = this.editor.schema.marks.strike;
    if (strikeType) {
      rules.push(
        markInputRule({
          find: /(?<=\S)(?<!~)~~([^\s~](?:[^~]*[^\s~])?)~~$/,
          type: strikeType,
        }),
      );
    }
    return rules;
  },
});

const MARKDOWN_PASTE_PATTERN =
  /(^#{1,6}\s|^[-*+]\s|^\d+\.\s|^>\s|^```|\*\*[^*\n]+\*\*|~~[^~\n]+~~|\[[^\]]+\]\([^)]+\)|^\|.+\|$)/m;

function runRichFormat(editor: Editor, action: MarkdownFormatAction) {
  const chain = editor.chain().focus();
  switch (action) {
    case "h1":
      chain.toggleHeading({ level: 1 }).run();
      return;
    case "h2":
      chain.toggleHeading({ level: 2 }).run();
      return;
    case "h3":
      chain.toggleHeading({ level: 3 }).run();
      return;
    case "bold":
      chain.toggleBold().run();
      return;
    case "italic":
      chain.toggleItalic().run();
      return;
    case "strike":
      chain.toggleStrike().run();
      return;
    case "inlineCode":
      chain.toggleCode().run();
      return;
    case "bulletList":
      chain.toggleBulletList().run();
      return;
    case "orderedList":
      chain.toggleOrderedList().run();
      return;
    case "taskList":
      chain.toggleTaskList().run();
      return;
    case "quote":
      chain.toggleBlockquote().run();
      return;
    case "codeBlock":
      chain.toggleCodeBlock().run();
      return;
    case "divider":
      chain.setHorizontalRule().run();
      return;
  }
}

export const RichMarkdownEditor = forwardRef<
  RichMarkdownEditorHandle,
  {
    value: string;
    onChange: (next: string) => void;
    ariaLabel: string;
    placeholder?: string;
    disabled?: boolean;
    className?: string;
    autoFocus?: boolean;
    documentKey?: string;
    onSelectionChange?: (snapshot: RichMarkdownSelectionSnapshot) => void;
    onCompositionChange?: (composing: boolean) => void;
    onKeyDown?: (event: KeyboardEvent) => boolean | void;
    onFocusChange?: (focused: boolean) => void;
    onPointerDown?: () => void;
  }
>(function RichMarkdownEditor(
  {
    value,
    onChange,
    ariaLabel,
    placeholder,
    disabled = false,
    className = "",
    autoFocus = false,
    documentKey,
    onSelectionChange,
    onCompositionChange,
    onKeyDown,
    onFocusChange,
    onPointerDown,
  },
  ref,
) {
  useLocale();
  const resolvedPlaceholder = placeholder ?? t("library.editor.placeholder");
  const formatItems = getMarkdownFormatItems();
  const [sourceMode, setSourceMode] = useState(false);
  const sourceTextareaRef = useRef<HTMLTextAreaElement>(null);
  const pendingSourceSelectionRef = useRef<{ start: number; end: number } | null>(
    null,
  );
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onSelectionChangeRef = useRef(onSelectionChange);
  onSelectionChangeRef.current = onSelectionChange;
  const onCompositionChangeRef = useRef(onCompositionChange);
  onCompositionChangeRef.current = onCompositionChange;
  const onKeyDownRef = useRef(onKeyDown);
  onKeyDownRef.current = onKeyDown;
  const onFocusChangeRef = useRef(onFocusChange);
  onFocusChangeRef.current = onFocusChange;
  const onPointerDownRef = useRef(onPointerDown);
  onPointerDownRef.current = onPointerDown;
  const valueRef = useRef(value);
  valueRef.current = value;
  const lastEmittedRef = useRef(value);
  const lastDocumentKeyRef = useRef<string | undefined>(documentKey);
  const editorRef = useRef<Editor | null>(null);
  const sourceModeRef = useRef(sourceMode);
  sourceModeRef.current = sourceMode;
  const composingRef = useRef(false);

  const extensions = useMemo(
    () => [
      StarterKit.configure({
        heading: { levels: [1, 2, 3, 4] },
        link: { openOnClick: false, autolink: true },
      }),
      TaskList,
      TaskItem.configure({ nested: true }),
      TableKit,
      Placeholder.configure({ placeholder: resolvedPlaceholder }),
      Markdown.configure({
        markedOptions: { gfm: true, breaks: false },
      }),
      CJK_MARKDOWN_INPUT_RULES,
      GhostTextExtension,
    ],
    [resolvedPlaceholder],
  );

  function computeSnapshot(
    ed: Editor | null = editorRef.current,
  ): RichMarkdownSelectionSnapshot {
    if (sourceModeRef.current) {
      const el = sourceTextareaRef.current;
      const text = valueRef.current;
      const start = el?.selectionStart ?? 0;
      const end = el?.selectionEnd ?? start;
      return {
        markdown: text,
        plainText: text,
        selectionStart: start,
        selectionEnd: end,
        pmFrom: start,
        pmTo: end,
        focused: Boolean(el && document.activeElement === el),
        composing: composingRef.current,
        sourceMode: true,
      };
    }
    if (!ed || ed.isDestroyed) {
      const text = valueRef.current;
      return {
        markdown: text,
        plainText: text,
        selectionStart: 0,
        selectionEnd: 0,
        pmFrom: 0,
        pmTo: 0,
        focused: false,
        composing: composingRef.current,
        sourceMode: false,
      };
    }
    const { doc, selection } = ed.state;
    const map = extractProseMirrorPlainMap(doc);
    const start = pmPosToPlainOffset(map, selection.from);
    const end =
      selection.from === selection.to
        ? start
        : pmPosToPlainOffset(map, selection.to);
    return {
      markdown: lastEmittedRef.current,
      plainText: map.plainText,
      selectionStart: Math.min(start, end),
      selectionEnd: Math.max(start, end),
      pmFrom: selection.from,
      pmTo: selection.to,
      focused: ed.isFocused,
      composing: composingRef.current || Boolean(ed.view?.composing),
      sourceMode: false,
    };
  }

  const editor = useEditor(
    {
      extensions,
      content: value,
      contentType: "markdown",
      editable: !disabled,
      immediatelyRender: typeof window !== "undefined",
      autofocus: autoFocus ? "end" : false,
      editorProps: {
        attributes: {
          role: "textbox",
          "aria-multiline": "true",
          "aria-label": ariaLabel,
          ...(disabled ? { "aria-disabled": "true" } : {}),
          class: "rich-markdown-prosemirror",
        },
        handleKeyDown(_view, event) {
          if (onKeyDownRef.current?.(event) === true) {
            return true;
          }
          return false;
        },
        handleDOMEvents: {
          compositionstart() {
            composingRef.current = true;
            onCompositionChangeRef.current?.(true);
            return false;
          },
          compositionend() {
            composingRef.current = false;
            onCompositionChangeRef.current?.(false);
            return false;
          },
          pointerdown() {
            onPointerDownRef.current?.();
            return false;
          },
        },
        handlePaste(_view, event) {
          const clipboard = event.clipboardData;
          if (!clipboard) return false;
          const html = clipboard.getData("text/html");
          const plain = clipboard.getData("text/plain");
          if (html || !plain || !MARKDOWN_PASTE_PATTERN.test(plain)) {
            return false;
          }
          const current = editorRef.current;
          if (!current || !current.isEditable) return false;
          event.preventDefault();
          current.commands.insertContent(plain, { contentType: "markdown" });
          return true;
        },
      },
      onUpdate({ editor: instance }) {
        const next = instance.getMarkdown();
        lastEmittedRef.current = next;
        valueRef.current = next;
        onChangeRef.current(next);
      },
      onSelectionUpdate({ editor: instance }) {
        onSelectionChangeRef.current?.(computeSnapshot(instance));
      },
      onFocus({ editor: instance }) {
        onFocusChangeRef.current?.(true);
        onSelectionChangeRef.current?.(computeSnapshot(instance));
      },
      onBlur({ editor: instance }) {
        onFocusChangeRef.current?.(false);
        onSelectionChangeRef.current?.(computeSnapshot(instance));
      },
    },
    [extensions, ariaLabel],
  );

  editorRef.current = editor;

  useEffect(() => {
    if (!editor || editor.isDestroyed || sourceMode) return;
    editor.setEditable(!disabled, false);
    try {
      const dom = editor.view?.dom;
      if (dom) {
        if (disabled) dom.setAttribute("aria-disabled", "true");
        else dom.removeAttribute("aria-disabled");
      }
    } catch {
      /* Editor view may not be mounted yet. */
    }
  }, [editor, disabled, sourceMode]);

  useEffect(() => {
    if (!editor || editor.isDestroyed || sourceMode) return;
    const docChanged = lastDocumentKeyRef.current !== documentKey;
    if (docChanged) lastDocumentKeyRef.current = documentKey;
    if (!docChanged && value === lastEmittedRef.current) return;
    const wasFocused = !docChanged && editor.isFocused;
    const prevFrom = editor.state.selection.from;
    const prevTo = editor.state.selection.to;
    lastEmittedRef.current = value;
    editor.commands.setContent(value, {
      contentType: "markdown",
      emitUpdate: false,
    });
    try {
      if (editor.view && !editor.isDestroyed) {
        editor.view.dispatch(
          editor.state.tr.setMeta(GHOST_TEXT_PLUGIN_KEY, null),
        );
      }
    } catch {
      /* Editor view may not be mounted yet. */
    }
    if (wasFocused) {
      const maxPos = editor.state.doc.content.size;
      const from = Math.min(prevFrom, maxPos);
      const to = Math.min(prevTo, maxPos);
      editor.commands.setTextSelection({ from, to });
    }
  }, [editor, value, sourceMode, documentKey]);

  useLayoutEffect(() => {
    if (!sourceMode) return;
    const pending = pendingSourceSelectionRef.current;
    const el = sourceTextareaRef.current;
    if (!pending || !el) return;
    pendingSourceSelectionRef.current = null;
    el.focus();
    el.setSelectionRange(pending.start, pending.end);
  }, [value, sourceMode]);

  const activeFormats = useEditorState({
    editor,
    selector: (ctx) => {
      const ed = ctx.editor;
      if (!ed) {
        return {
          h1: false,
          h2: false,
          h3: false,
          bold: false,
          italic: false,
          strike: false,
          inlineCode: false,
          bulletList: false,
          orderedList: false,
          taskList: false,
          quote: false,
          codeBlock: false,
        };
      }
      return {
        h1: ed.isActive("heading", { level: 1 }),
        h2: ed.isActive("heading", { level: 2 }),
        h3: ed.isActive("heading", { level: 3 }),
        bold: ed.isActive("bold"),
        italic: ed.isActive("italic"),
        strike: ed.isActive("strike"),
        inlineCode: ed.isActive("code"),
        bulletList: ed.isActive("bulletList"),
        orderedList: ed.isActive("orderedList"),
        taskList: ed.isActive("taskList"),
        quote: ed.isActive("blockquote"),
        codeBlock: ed.isActive("codeBlock"),
      };
    },
  });

  useImperativeHandle(
    ref,
    () => ({
      focus(position = "start") {
        if (sourceModeRef.current) {
          const el = sourceTextareaRef.current;
          if (!el) return;
          el.focus({ preventScroll: true });
          if (position === "preserve") return;
          const offset = position === "end" ? el.value.length : 0;
          el.setSelectionRange(offset, offset);
          return;
        }
        if (position === "preserve") {
          editorRef.current?.commands.focus(null);
          return;
        }
        editorRef.current?.commands.focus(position);
      },
      getSnapshot() {
        return computeSnapshot();
      },
      setGhostText(ghost) {
        const current = editorRef.current;
        if (!current || current.isDestroyed || sourceModeRef.current || !current.view) {
          return;
        }
        current.view.dispatch(
          current.state.tr.setMeta(GHOST_TEXT_PLUGIN_KEY, ghost),
        );
      },
      insertTextAtSelection(text) {
        if (!text) return false;
        if (sourceModeRef.current) {
          const el = sourceTextareaRef.current;
          if (!el) return false;
          const start = el.selectionStart ?? valueRef.current.length;
          const end = el.selectionEnd ?? start;
          const before = valueRef.current.slice(0, start);
          const after = valueRef.current.slice(end);
          const next = before + text + after;
          const caret = start + text.length;
          pendingSourceSelectionRef.current = { start: caret, end: caret };
          onChangeRef.current(next);
          return true;
        }
        const current = editorRef.current;
        if (!current || current.isDestroyed || !current.isEditable) return false;
        if (!text.includes("\n")) {
          const { from, to } = current.state.selection;
          current.view.dispatch(
            current.state.tr
              .insertText(text, from, to)
              .setMeta(GHOST_TEXT_PLUGIN_KEY, null)
              .scrollIntoView(),
          );
          return true;
        }
        current.view?.dispatch(
          current.state.tr.setMeta(GHOST_TEXT_PLUGIN_KEY, null),
        );
        return current
          .chain()
          .focus()
          .insertContent(text, { contentType: "markdown" })
          .run();
      },
      selectQuoteNear(quote, approxPlainOffset) {
        if (!quote) return false;
        if (sourceModeRef.current) {
          const el = sourceTextareaRef.current;
          if (!el) return false;
          const text = valueRef.current;
          let found =
            text.slice(approxPlainOffset, approxPlainOffset + quote.length) ===
            quote
              ? approxPlainOffset
              : -1;
          if (found < 0) {
            let bestDist = Number.POSITIVE_INFINITY;
            let cursor = 0;
            while (cursor <= text.length) {
              const idx = text.indexOf(quote, cursor);
              if (idx < 0) break;
              const d = Math.abs(idx - Math.max(0, approxPlainOffset));
              if (d < bestDist) {
                bestDist = d;
                found = idx;
              }
              cursor = idx + 1;
            }
          }
          if (found < 0) return false;
          el.focus();
          el.setSelectionRange(found, found + quote.length);
          onSelectionChangeRef.current?.(computeSnapshot());
          return true;
        }
        const current = editorRef.current;
        if (!current || current.isDestroyed) return false;
        const range = findQuotePmRange(
          current.state.doc,
          quote,
          approxPlainOffset,
        );
        if (!range) return false;
        return current
          .chain()
          .focus()
          .setTextSelection(range)
          .scrollIntoView()
          .run();
      },
    }),
    [],
  );

  function toggleSourceMode() {
    if (sourceMode) {
      if (editor && !editor.isDestroyed) {
        lastEmittedRef.current = value;
        editor.commands.setContent(value, {
          contentType: "markdown",
          emitUpdate: false,
        });
      }
      setSourceMode(false);
      requestAnimationFrame(() => editor?.commands.focus("end"));
      return;
    }
    setSourceMode(true);
    requestAnimationFrame(() => sourceTextareaRef.current?.focus());
  }

  function applySourceFormat(action: MarkdownFormatAction) {
    const el = sourceTextareaRef.current;
    const startPos = el?.selectionStart ?? value.length;
    const endPos = el?.selectionEnd ?? startPos;
    const result = applyMarkdownFormat(value, startPos, endPos, action);
    pendingSourceSelectionRef.current = {
      start: result.selectStart,
      end: result.selectEnd,
    };
    onChange(result.next);
  }

  return (
    <div
      className={`rich-markdown-shell${className ? ` ${className}` : ""}`}
      data-mode={sourceMode ? "source" : "rich"}
    >
      <div
        className="rich-format-bar draft-format-bar"
        role="toolbar"
        aria-label={t("library.editor.toolbarAria")}
      >
        {formatItems.map(([action, label, tip]) => {
          const pressed =
            !sourceMode &&
            action !== "divider" &&
            Boolean(activeFormats?.[action]);
          return (
            <Button
              key={action}
              type="button"
              variant="ghost"
              size="xs"
              disabled={disabled}
              title={tip}
              aria-pressed={action !== "divider" && !sourceMode ? pressed : undefined}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                if (sourceMode) {
                  applySourceFormat(action);
                  return;
                }
                if (editor && !editor.isDestroyed) {
                  runRichFormat(editor, action);
                }
              }}
            >
              {label}
            </Button>
          );
        })}
        <Button
          type="button"
          variant="ghost"
          size="xs"
          className="rich-source-toggle"
          disabled={disabled}
          aria-pressed={sourceMode}
          title={
            sourceMode
              ? t("library.editor.switchToRich")
              : t("library.editor.switchToSource")
          }
          onMouseDown={(e) => e.preventDefault()}
          onClick={toggleSourceMode}
        >
          <Code2 className="w-3.5 h-3.5" strokeWidth={1.75} aria-hidden="true" />
          <span>{t("library.editor.source")}</span>
        </Button>
      </div>

      {sourceMode ? (
        <Textarea
          unstyled
          ref={sourceTextareaRef}
          className="rich-markdown-source draft-body-input"
          aria-label={ariaLabel}
          disabled={disabled}
          value={value}
          onChange={(e) => {
            valueRef.current = e.target.value;
            lastEmittedRef.current = e.target.value;
            onChange(e.target.value);
          }}
          onSelect={() => onSelectionChangeRef.current?.(computeSnapshot())}
          onKeyUp={() => onSelectionChangeRef.current?.(computeSnapshot())}
          onFocus={() => {
            onFocusChangeRef.current?.(true);
            onSelectionChangeRef.current?.(computeSnapshot());
          }}
          onBlur={() => {
            onFocusChangeRef.current?.(false);
            onSelectionChangeRef.current?.(computeSnapshot());
          }}
          onCompositionStart={() => {
            composingRef.current = true;
            onCompositionChangeRef.current?.(true);
          }}
          onCompositionEnd={() => {
            composingRef.current = false;
            onCompositionChangeRef.current?.(false);
            onSelectionChangeRef.current?.(computeSnapshot());
          }}
          onPointerDown={() => onPointerDownRef.current?.()}
          onKeyDown={(e) => {
            if (onKeyDownRef.current?.(e.nativeEvent) === true) {
              e.preventDefault();
            }
          }}
          placeholder={resolvedPlaceholder}
        />
      ) : (
        <div className="rich-markdown-editor document-body">
          <EditorContent editor={editor} />
        </div>
      )}
    </div>
  );
});
