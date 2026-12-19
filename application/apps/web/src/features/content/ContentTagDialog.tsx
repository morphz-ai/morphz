import { useEffect, useMemo, useRef, useState } from "react";
import { Check, Loader2, Plus, Tag, X } from "lucide-react";
import type { WorkspaceClient } from "../../client.js";
import type { PlatformContentTag } from "../../platform-client.js";
import {
  Badge,
  Button,
  Dialog,
  DialogBody,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Separator,
} from "../../components/ui/index.js";
import { t, useLocale } from "../../i18n/index.js";

const MAX_TAG_LENGTH = 40;
const MAX_TAGS_PER_ITEM = 20;

function normalizeTagInput(raw: string): { key: string; label: string } {
  const label = raw.normalize("NFKC").replace(/\s+/gu, " ").trim();
  const key = label.toLocaleLowerCase("en-US");
  return { key, label };
}

function sameTagSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const keysA = a.map((item) => normalizeTagInput(item).key);
  const keysB = b.map((item) => normalizeTagInput(item).key);
  for (let i = 0; i < keysA.length; i++) {
    if (keysA[i] !== keysB[i] || a[i] !== b[i]) return false;
  }
  return true;
}

export function ContentTagDialog({
  open,
  contentId,
  title,
  revision,
  initialTags,
  client,
  onClose,
  onSaved,
}: {
  open: boolean;
  contentId: string;
  title: string;
  revision: number;
  initialTags: readonly string[];
  client: WorkspaceClient;
  onClose: () => void;
  onSaved?: (result: {
    contentId: string;
    revision: number;
    tags: string[];
  }) => void;
}) {
  useLocale();
  const [tags, setTags] = useState<string[]>(() => [...initialTags]);
  const [draft, setDraft] = useState("");
  const [suggestions, setSuggestions] = useState<PlatformContentTag[]>([]);
  const [loadingSuggestions, setLoadingSuggestions] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setTags([...initialTags]);
    setDraft("");
    setError("");
    setLoadError("");
    setSaving(false);
  }, [open, contentId, initialTags]);

  useEffect(() => {
    if (!open || !client.online) return;
    const controller = new AbortController();
    setLoadingSuggestions(true);
    setLoadError("");
    void client
      .listContentTags({ archived: "exclude", limit: 100 }, controller.signal)
      .then((page) => {
        if (controller.signal.aborted) return;
        setSuggestions(page.items);
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        setLoadError(
          err instanceof Error ? err.message : t("library.tags.loadFailed"),
        );
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoadingSuggestions(false);
      });
    return () => controller.abort();
  }, [open, client, contentId]);

  const selectedKeys = useMemo(
    () => new Set(tags.map((item) => normalizeTagInput(item).key)),
    [tags],
  );

  const normalizedDraft = normalizeTagInput(draft);
  const filteredSuggestions = useMemo(() => {
    if (!normalizedDraft.key) return suggestions;
    return suggestions.filter(
      (item) =>
        item.tagKey.includes(normalizedDraft.key) ||
        item.label.toLocaleLowerCase("en-US").includes(normalizedDraft.key),
    );
  }, [suggestions, normalizedDraft.key]);

  const unchanged = sameTagSet(tags, initialTags);

  function addTag(raw: string) {
    const { key, label } = normalizeTagInput(raw);
    if (!label) return;
    if (label.length > MAX_TAG_LENGTH) {
      setError(t("library.tags.tooLong"));
      return;
    }
    if (selectedKeys.has(key)) {
      setDraft("");
      setError("");
      return;
    }
    if (tags.length >= MAX_TAGS_PER_ITEM) {
      setError(t("library.tags.tooMany"));
      return;
    }
    const existing = suggestions.find((item) => item.tagKey === key);
    setTags((prev) => [...prev, existing ? existing.label : label]);
    setDraft("");
    setError("");
  }

  function toggleTag(label: string) {
    const { key } = normalizeTagInput(label);
    if (selectedKeys.has(key)) {
      setTags((prev) =>
        prev.filter((item) => normalizeTagInput(item).key !== key),
      );
      setError("");
      return;
    }
    if (tags.length >= MAX_TAGS_PER_ITEM) {
      setError(t("library.tags.tooMany"));
      return;
    }
    setTags((prev) => [...prev, label]);
    setError("");
  }

  function removeTag(label: string) {
    const { key } = normalizeTagInput(label);
    setTags((prev) =>
      prev.filter((item) => normalizeTagInput(item).key !== key),
    );
    setError("");
  }

  async function handleSave() {
    if (saving || !client.online) return;
    let nextTags = tags;
    if (draft.trim()) {
      const pending = normalizeTagInput(draft);
      if (pending.label.length > MAX_TAG_LENGTH) {
        setError(t("library.tags.tooLong"));
        return;
      }
      if (!selectedKeys.has(pending.key)) {
        if (tags.length >= MAX_TAGS_PER_ITEM) {
          setError(t("library.tags.tooMany"));
          return;
        }
        const existing = suggestions.find((item) => item.tagKey === pending.key);
        nextTags = [...tags, existing ? existing.label : pending.label];
      }
    }
    if (sameTagSet(nextTags, initialTags)) {
      onClose();
      return;
    }
    setSaving(true);
    setError("");
    try {
      const receipt = await client.updateContentTags({
        commandId: crypto.randomUUID(),
        contentId,
        expectedRevision: revision,
        tags: nextTags,
      });
      onSaved?.(receipt);
      onClose();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : t("library.tags.saveFailed"),
      );
    } finally {
      setSaving(false);
    }
  }

  if (!open) return null;

  return (
    <Dialog
      open={open}
      size="sm"
      busy={saving}
      onClose={onClose}
      aria-labelledby="content-tag-dialog-title"
      className="content-tag-dialog"
    >
      <DialogHeader>
        <DialogTitle id="content-tag-dialog-title">
          {t("library.tags.dialogTitle")}
        </DialogTitle>
        <DialogClose disabled={saving} onClick={onClose} />
      </DialogHeader>
      <DialogBody>
        <DialogDescription>
          {t("library.tags.dialogDescription", { title })}
        </DialogDescription>

        <div className="content-tag-dialog-section">
          <div className="content-tag-dialog-label">
            <span>{t("library.tags.currentLabel")}</span>
            <span className="content-tag-dialog-count">
              {tags.length}/{MAX_TAGS_PER_ITEM}
            </span>
          </div>
          <div className="content-tag-dialog-chips">
            {tags.length === 0 ? (
              <span className="content-tag-dialog-empty">
                {t("library.tags.currentEmpty")}
              </span>
            ) : (
              tags.map((label) => (
                <Badge
                  key={normalizeTagInput(label).key}
                  variant="default"
                  className="content-tag-editor-chip"
                >
                  <Tag className="w-3 h-3 shrink-0" aria-hidden="true" />
                  <span>{label}</span>
                  <Button
                    variant="ghost"
                    type="button"
                    className="content-tag-chip-remove"
                    disabled={saving}
                    aria-label={t("library.tags.removeTagAria", { tag: label })}
                    onClick={() => removeTag(label)}
                  >
                    <X className="w-3 h-3" aria-hidden="true" />
                  </Button>
                </Badge>
              ))
            )}
          </div>
        </div>

        <div className="content-tag-dialog-input-row">
          <Input
            ref={inputRef}
            value={draft}
            disabled={saving}
            maxLength={MAX_TAG_LENGTH + 8}
            aria-label={t("library.tags.inputAria")}
            placeholder={t("library.tags.inputPlaceholder")}
            onChange={(e) => {
              setDraft(e.target.value);
              if (error) setError("");
            }}
            onKeyDown={(e) => {
              if (
                e.key === "Enter" &&
                !e.nativeEvent.isComposing &&
                e.keyCode !== 229
              ) {
                e.preventDefault();
                addTag(draft);
              }
            }}
          />
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={saving || !normalizedDraft.label}
            onClick={() => {
              addTag(draft);
              inputRef.current?.focus();
            }}
          >
            <Plus className="w-3.5 h-3.5" aria-hidden="true" />
            <span>{t("library.tags.addButton")}</span>
          </Button>
        </div>

        {error && (
          <p className="content-tag-dialog-error" role="alert">
            {error}
          </p>
        )}

        <Separator />

        <div className="content-tag-dialog-section">
          <div className="content-tag-dialog-label">
            <span>{t("library.tags.existingLabel")}</span>
            {loadingSuggestions && (
              <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
            )}
          </div>
          {loadError ? (
            <p className="content-tag-dialog-empty">{loadError}</p>
          ) : filteredSuggestions.length === 0 ? (
            <p className="content-tag-dialog-empty">
              {loadingSuggestions
                ? t("library.tags.loading")
                : suggestions.length === 0
                  ? t("library.tags.existingEmpty")
                  : t("library.tags.noMatch")}
            </p>
          ) : (
            <div className="content-tag-suggestions">
              {filteredSuggestions.map((item) => {
                const active = selectedKeys.has(item.tagKey);
                return (
                  <Button
                    variant="ghost"
                    type="button"
                    key={item.tagKey}
                    className={`content-tag-suggestion${active ? " is-selected" : ""}`}
                    aria-pressed={active}
                    disabled={saving}
                    title={t("library.tags.countTooltip", { count: item.count })}
                    onClick={() => toggleTag(item.label)}
                  >
                    {active ? (
                      <Check className="w-3 h-3 shrink-0" aria-hidden="true" />
                    ) : (
                      <Tag className="w-3 h-3 shrink-0" aria-hidden="true" />
                    )}
                    <span className="truncate">{item.label}</span>
                    <span className="content-tag-suggestion-count">
                      {item.count}
                    </span>
                  </Button>
                );
              })}
            </div>
          )}
        </div>
      </DialogBody>
      <DialogFooter>
        <Button
          type="button"
          variant="secondary"
          size="sm"
          disabled={saving}
          onClick={onClose}
        >
          {t("library.common.cancel")}
        </Button>
        <Button
          type="button"
          variant="primary"
          size="sm"
          disabled={saving || !client.online || (unchanged && !draft.trim())}
          onClick={() => void handleSave()}
        >
          {saving ? t("library.tags.savingButton") : t("library.tags.saveButton")}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
