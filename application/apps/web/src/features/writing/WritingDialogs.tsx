import { useRef } from "react";
import type {
  WritingMetrics,
  WritingModels,
  WritingPreferences,
  WritingRecord,
} from "../../../../writing/public/app.mjs";
import { CollectionSearch } from "../../CollectionSearch.js";
import {
  Button,
  Dialog,
  DialogBody,
  DialogClose,
  DialogHeader,
  DialogTitle,
  Select,
  Switch,
} from "../../components/ui/index.js";
import { t, useLocale } from "../../i18n/index.js";
import { formatNumber, formatShortDate } from "../../i18n/format.js";

function formatTimeMs(ms: number | null): string {
  return ms === null
    ? t("script.writing.notAvailable")
    : t("script.writing.seconds", { value: (ms / 1000).toFixed(2) });
}

function formatTokenCount(value: number | null): string {
  return value === null ? t("script.writing.notAvailable") : formatNumber(value);
}

export function WritingLibraryDialog({
  open,
  onClose,
  titleSearch,
  query,
  onQueryChange,
  statusText,
  statusWarning,
  entries,
  currentId,
  loading,
  hasMore,
  canExport,
  onCreateNew,
  onImportFile,
  onExportCurrent,
  onSelectEntry,
  onLoadMore,
}: {
  open: boolean;
  onClose: () => void;
  titleSearch: boolean;
  query: string;
  onQueryChange: (next: string) => void;
  statusText: string;
  statusWarning?: boolean;
  entries: WritingRecord[];
  currentId: string | null;
  loading: boolean;
  hasMore: boolean;
  canExport: boolean;
  onCreateNew: () => void;
  onImportFile: (file: File) => void;
  onExportCurrent: () => void;
  onSelectEntry: (entry: WritingRecord) => void;
  onLoadMore: () => void;
}) {
  useLocale();
  const fileInputRef = useRef<HTMLInputElement>(null);

  return (
    <Dialog
      open={open}
      onClose={onClose}
      size="md"
      lightDismiss
      aria-label={t("script.writing.docsTitle")}
      className="writing-library-dialog"
    >
      <DialogHeader>
        <DialogTitle>{t("script.writing.docsTitle")}</DialogTitle>
        <DialogClose
          onClick={onClose}
          aria-label={t("script.writing.closeDocsAria")}
        />
      </DialogHeader>
      <DialogBody className="writing-library-body">
        <div className="writing-library-actions">
          <Button
            type="button"
            variant="default"
            size="sm"
            onClick={onCreateNew}
          >
            {t("script.writing.new")}
          </Button>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => fileInputRef.current?.click()}
          >
            {t("script.writing.importText")}
          </Button>
          <input
            ref={fileInputRef}
            type="file"
            hidden
            accept=".txt,.md,text/plain,text/markdown"
            aria-label={t("script.writing.importAria")}
            onChange={(event) => {
              const chosen = event.currentTarget.files?.[0];
              event.currentTarget.value = "";
              if (chosen) onImportFile(chosen);
            }}
          />
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="ml-auto"
            disabled={!canExport}
            onClick={onExportCurrent}
          >
            {t("script.writing.exportCurrent")}
          </Button>
        </div>

        {titleSearch && (
          <CollectionSearch
            type="search"
            size="default"
            className="w-full"
            label={t("script.writing.searchDocsLabel")}
            placeholder={t("script.writing.searchDocsPlaceholder")}
            value={query}
            clearLabel={t("script.writing.clearDocsSearch")}
            onChange={onQueryChange}
            autoFocus
            maxLength={200}
          />
        )}

        {statusText && (
          <p
            className="writing-dialog-status"
            data-tone={statusWarning ? "warning" : undefined}
            role="status"
          >
            {statusText}
          </p>
        )}

        {entries.length > 0 && (
          <ol
            className="writing-library-list"
            aria-label={t("script.writing.docsListAria")}
          >
            {entries.map((entry) => {
              const active = entry.id === currentId;
              const dateStamp = entry.modifiedAt ?? entry.updatedAt;
              return (
                <li key={entry.id}>
                  <Button
                    type="button"
                    variant="ghost"
                    className="writing-library-item"
                    aria-current={active ? "page" : undefined}
                    onClick={() => onSelectEntry(entry)}
                  >
                    <span className="writing-library-item-title">
                      {entry.title || t("script.writing.untitled")}
                    </span>
                    {entry.projectTitle && (
                      <span className="writing-library-project-pill">
                        {entry.projectTitle}
                      </span>
                    )}
                    {dateStamp ? (
                      <time className="writing-library-item-date">
                        {formatShortDate(dateStamp, {
                          month: "numeric",
                          day: "numeric",
                        })}
                      </time>
                    ) : null}
                  </Button>
                </li>
              );
            })}
          </ol>
        )}

        {hasMore && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={loading}
            onClick={onLoadMore}
          >
            {t("script.common.loadMore")}
          </Button>
        )}
      </DialogBody>
    </Dialog>
  );
}

export function WritingSettingsDialog({
  open,
  onClose,
  config,
  statusText,
  preferences,
  metrics,
  onChangePreferences,
}: {
  open: boolean;
  onClose: () => void;
  config: WritingModels | null;
  statusText: string;
  preferences: WritingPreferences;
  metrics: WritingMetrics | null;
  onChangePreferences: (patch: Partial<WritingPreferences>) => void;
}) {
  useLocale();
  const models = config?.models ?? [];
  const selectedModel = models.find((m) => m.alias === preferences.model);
  const thinkingDisabled =
    !selectedModel || !(selectedModel.thinkingOn && selectedModel.thinkingOff);
  const thinkingHint =
    !selectedModel || (selectedModel.thinkingOn && selectedModel.thinkingOff)
      ? t("script.writing.thinkingHintDefault")
      : selectedModel.thinkingOn
        ? t("script.writing.thinkingHintOnlyOn")
        : t("script.writing.thinkingHintOnlyOff");

  return (
    <Dialog
      open={open}
      onClose={onClose}
      size="sm"
      lightDismiss
      aria-label={t("script.writing.settingsTitle")}
      className="writing-settings-dialog"
    >
      <DialogHeader>
        <DialogTitle>{t("script.writing.settingsTitle")}</DialogTitle>
        <DialogClose
          onClick={onClose}
          aria-label={t("script.writing.closeSettingsAria")}
        />
      </DialogHeader>
      <DialogBody className="writing-settings-body">
        {statusText && (
          <p className="writing-dialog-status" role="status">
            {statusText}
          </p>
        )}

        <div className="writing-setting-row">
          <span className="writing-setting-label">
            {t("script.writing.modelLabel")}
          </span>
          <Select
            aria-label={t("script.writing.modelLabel")}
            className="writing-setting-select"
            value={preferences.model ?? ""}
            disabled={!models.length}
            onChange={(event) =>
              onChangePreferences({ model: event.currentTarget.value })
            }
          >
            {models.length === 0 ? (
              <option value="">{t("script.writing.notConnected")}</option>
            ) : (
              models.map((m) => (
                <option key={m.alias} value={m.alias}>
                  {m.alias}
                </option>
              ))
            )}
          </Select>
        </div>

        <label className="writing-setting-row">
          <span className="writing-setting-copy">
            <span>{t("script.writing.thinkingLabel")}</span>
            <small>{thinkingHint}</small>
          </span>
          <Switch
            checked={preferences.thinking}
            disabled={thinkingDisabled}
            aria-label={t("script.writing.thinkingLabel")}
            onChange={(event) =>
              onChangePreferences({ thinking: event.currentTarget.checked })
            }
          />
        </label>

        <label className="writing-setting-row">
          <span className="writing-setting-copy">
            <span>{t("script.writing.autoCompleteLabel")}</span>
            <small>{t("script.writing.autoCompleteHint")}</small>
          </span>
          <Switch
            checked={preferences.auto}
            aria-label={t("script.writing.autoCompleteLabel")}
            onChange={(event) =>
              onChangePreferences({ auto: event.currentTarget.checked })
            }
          />
        </label>

        <label className="writing-setting-row">
          <span className="writing-setting-copy">
            <span>{t("script.writing.autoReviewLabel")}</span>
            <small>{t("script.writing.autoReviewHint")}</small>
          </span>
          <Switch
            checked={preferences.review}
            aria-label={t("script.writing.autoReviewLabel")}
            onChange={(event) =>
              onChangePreferences({ review: event.currentTarget.checked })
            }
          />
        </label>

        <label className="writing-setting-row">
          <span className="writing-setting-copy">
            <span>{t("script.writing.measureLabel")}</span>
            <small>{t("script.writing.measureHint")}</small>
          </span>
          <Switch
            checked={preferences.measure}
            aria-label={t("script.writing.measureLabel")}
            onChange={(event) =>
              onChangePreferences({ measure: event.currentTarget.checked })
            }
          />
        </label>

        {preferences.measure && metrics && (
          <dl
            className="writing-metrics-list"
            aria-label={t("script.writing.metricsAria")}
          >
            <dt>{t("script.writing.metricModel")}</dt>
            <dd>{metrics.model}</dd>
            <dt>{t("script.writing.metricEffort")}</dt>
            <dd>{metrics.configuredEffort}</dd>
            <dt>{t("script.writing.metricFirstText")}</dt>
            <dd>{formatTimeMs(metrics.firstTextMs)}</dd>
            <dt>{t("script.writing.metricComplete")}</dt>
            <dd>{formatTimeMs(metrics.completeMs)}</dd>
            <dt>{t("script.writing.metricInputTokens")}</dt>
            <dd>{formatTokenCount(metrics.inputTokens)}</dd>
            <dt>{t("script.writing.metricCachedTokens")}</dt>
            <dd>{formatTokenCount(metrics.cachedTokens)}</dd>
            <dt>{t("script.writing.metricOutputTokens")}</dt>
            <dd>{formatTokenCount(metrics.outputTokens)}</dd>
            <dt>{t("script.writing.metricReasoningTokens")}</dt>
            <dd>{formatTokenCount(metrics.reasoningTokens)}</dd>
          </dl>
        )}
      </DialogBody>
    </Dialog>
  );
}
