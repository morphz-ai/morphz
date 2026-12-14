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

const DATE_FORMAT = new Intl.DateTimeFormat("zh-CN", {
  month: "numeric",
  day: "numeric",
});
const COUNT_FORMAT = new Intl.NumberFormat("zh-CN");

function formatTimeMs(ms: number | null): string {
  return ms === null ? "未取得" : `${(ms / 1000).toFixed(2)} 秒`;
}

function formatTokenCount(value: number | null): string {
  return value === null ? "未取得" : COUNT_FORMAT.format(value);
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
  const fileInputRef = useRef<HTMLInputElement>(null);

  return (
    <Dialog
      open={open}
      onClose={onClose}
      size="md"
      lightDismiss
      aria-label="文稿"
      className="writing-library-dialog"
    >
      <DialogHeader>
        <DialogTitle>文稿</DialogTitle>
        <DialogClose onClick={onClose} aria-label="关闭文稿目录" />
      </DialogHeader>
      <DialogBody className="writing-library-body">
        <div className="writing-library-actions">
          <Button
            type="button"
            variant="default"
            size="sm"
            onClick={onCreateNew}
          >
            新建
          </Button>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => fileInputRef.current?.click()}
          >
            导入文本
          </Button>
          <input
            ref={fileInputRef}
            type="file"
            hidden
            accept=".txt,.md,text/plain,text/markdown"
            aria-label="导入文本文稿"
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
            导出当前文稿
          </Button>
        </div>

        {titleSearch && (
          <CollectionSearch
            type="search"
            size="default"
            className="w-full"
            label="查找文稿"
            placeholder="按标题查找文稿"
            value={query}
            clearLabel="清除文稿搜索"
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
          <ol className="writing-library-list" aria-label="文稿列表">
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
                      {entry.title || "未命名文稿"}
                    </span>
                    {entry.projectTitle && (
                      <span className="writing-library-project-pill">
                        {entry.projectTitle}
                      </span>
                    )}
                    {dateStamp ? (
                      <time className="writing-library-item-date">
                        {DATE_FORMAT.format(dateStamp)}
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
            继续加载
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
  const models = config?.models ?? [];
  const selectedModel = models.find((m) => m.alias === preferences.model);
  const thinkingDisabled =
    !selectedModel || !(selectedModel.thinkingOn && selectedModel.thinkingOff);
  const thinkingHint =
    !selectedModel || (selectedModel.thinkingOn && selectedModel.thinkingOff)
      ? "开启后可能需要更久。"
      : selectedModel.thinkingOn
        ? "这个模型只配置了开启思考。"
        : "这个模型只配置了关闭思考。";

  return (
    <Dialog
      open={open}
      onClose={onClose}
      size="sm"
      lightDismiss
      aria-label="写作设置"
      className="writing-settings-dialog"
    >
      <DialogHeader>
        <DialogTitle>写作设置</DialogTitle>
        <DialogClose onClick={onClose} aria-label="关闭写作设置" />
      </DialogHeader>
      <DialogBody className="writing-settings-body">
        {statusText && (
          <p className="writing-dialog-status" role="status">
            {statusText}
          </p>
        )}

        <div className="writing-setting-row">
          <span className="writing-setting-label">写作模型</span>
          <Select
            aria-label="写作模型"
            className="writing-setting-select"
            value={preferences.model ?? ""}
            disabled={!models.length}
            onChange={(event) =>
              onChangePreferences({ model: event.currentTarget.value })
            }
          >
            {models.length === 0 ? (
              <option value="">暂未连接</option>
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
            <span>深度思考</span>
            <small>{thinkingHint}</small>
          </span>
          <Switch
            checked={preferences.thinking}
            disabled={thinkingDisabled}
            aria-label="深度思考"
            onChange={(event) =>
              onChangePreferences({ thinking: event.currentTarget.checked })
            }
          />
        </label>

        <label className="writing-setting-row">
          <span className="writing-setting-copy">
            <span>停顿自动补全</span>
            <small>输入停顿约半秒后在光标处给出续写候选。</small>
          </span>
          <Switch
            checked={preferences.auto}
            aria-label="停顿自动补全"
            onChange={(event) =>
              onChangePreferences({ auto: event.currentTarget.checked })
            }
          />
        </label>

        <label className="writing-setting-row">
          <span className="writing-setting-copy">
            <span>句末自动校对</span>
            <small>写完一句停顿后检查用词、逻辑与时间线。</small>
          </span>
          <Switch
            checked={preferences.review}
            aria-label="句末自动校对"
            onChange={(event) =>
              onChangePreferences({ review: event.currentTarget.checked })
            }
          />
        </label>

        <label className="writing-setting-row">
          <span className="writing-setting-copy">
            <span>记录本次请求指标</span>
            <small>主动点击补全或校对时显示耗时与 Token 用量。</small>
          </span>
          <Switch
            checked={preferences.measure}
            aria-label="记录本次请求指标"
            onChange={(event) =>
              onChangePreferences({ measure: event.currentTarget.checked })
            }
          />
        </label>

        {preferences.measure && metrics && (
          <dl className="writing-metrics-list" aria-label="请求统计指标">
            <dt>本次模型</dt>
            <dd>{metrics.model}</dd>
            <dt>思考档位</dt>
            <dd>{metrics.configuredEffort}</dd>
            <dt>首次文字</dt>
            <dd>{formatTimeMs(metrics.firstTextMs)}</dd>
            <dt>候选完成</dt>
            <dd>{formatTimeMs(metrics.completeMs)}</dd>
            <dt>输入 Token</dt>
            <dd>{formatTokenCount(metrics.inputTokens)}</dd>
            <dt>其中缓存</dt>
            <dd>{formatTokenCount(metrics.cachedTokens)}</dd>
            <dt>输出 Token</dt>
            <dd>{formatTokenCount(metrics.outputTokens)}</dd>
            <dt>推理 Token</dt>
            <dd>{formatTokenCount(metrics.reasoningTokens)}</dd>
          </dl>
        )}
      </DialogBody>
    </Dialog>
  );
}
