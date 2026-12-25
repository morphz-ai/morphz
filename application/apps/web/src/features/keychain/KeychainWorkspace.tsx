import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { createPortal } from "react-dom";
import {
  ChevronLeft,
  Copy,
  Download,
  Eye,
  EyeOff,
  History,
  KeyRound,
  Lock,
  Plus,
  RefreshCw,
  Search,
  ShieldAlert,
  Trash2,
} from "lucide-react";
import {
  keychainDeleteResponseSchema,
  keychainReadResponseSchema,
  keychainScopeOptionsResponseSchema,
  managedSecretSchema,
  secretAliasRegex,
  type KeychainScopeOptionItem,
  type ManagedSecret,
  type SecretBackendStatus,
  type SecretImportCandidate,
  type SecretScopeKind,
  type SecretUseAuditRecord,
} from "../../../../../packages/core/src/keychain.js";
import { applicationCall } from "../../application-transport.js";
import type { WorkspaceClient } from "../../client.js";
import { Tooltip } from "../../ui/Tooltip.js";
import {
  Button,
  Dialog,
  DialogBody,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  FieldError,
  Input,
  Select,
} from "../../components/ui/index.js";
import {
  formatSecretTime,
  secretBackendLabel,
  secretScopeDeleteImpact,
  secretScopeLabel,
  secretScopeShortLabel,
  writableBackends,
} from "./keychain-helpers.js";
import { t, useLocale } from "../../i18n/index.js";

const SCOPE_FILTER_IDS: readonly ("all" | SecretScopeKind)[] = [
  "all",
  "runtime",
  "context",
  "session",
  "objective",
  "execution_target",
];

export function KeychainWorkspace({
  client,
  active,
  toolbarTarget,
  onNotice,
}: {
  client: WorkspaceClient;
  active: boolean;
  toolbarTarget?: HTMLElement | null;
  onNotice?: (message: string) => void;
}) {
  useLocale();
  const canManage = Boolean(client.boot?.capabilities.keychain);
  const [secrets, setSecrets] = useState<ManagedSecret[]>([]);
  const [backends, setBackends] = useState<SecretBackendStatus[]>([]);
  const [defaultBackend, setDefaultBackend] = useState("");
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState("");
  const [loadedOnce, setLoadedOnce] = useState(false);

  const [query, setQuery] = useState("");
  const [scopeFilter, setScopeFilter] = useState<"all" | SecretScopeKind>("all");
  const [selectedName, setSelectedName] = useState<string | null>(null);
  const [mobileDetailOpen, setMobileDetailOpen] = useState(false);

  const [usageOpen, setUsageOpen] = useState(false);
  const [usageLoading, setUsageLoading] = useState(false);
  const [usageError, setUsageError] = useState("");
  const [usageRecords, setUsageRecords] = useState<SecretUseAuditRecord[]>([]);

  const [editorMode, setEditorMode] = useState<
    | { kind: "create" }
    | { kind: "rotate"; secret: ManagedSecret }
    | null
  >(null);
  const [importOpen, setImportOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<ManagedSecret | null>(null);

  const abortRef = useRef<AbortController | null>(null);

  const loadSecrets = useCallback(
    async (cursor?: string) => {
      if (!canManage) return;
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      if (cursor) {
        setLoadingMore(true);
      } else {
        setLoading(true);
        setError("");
      }
      try {
        const page = keychainReadResponseSchema.parse(
          await applicationCall(
            "keychain.read",
            {
              collection: "secrets",
              limit: 50,
              ...(cursor ? { cursor } : {}),
            },
            { signal: controller.signal },
          ),
        );
        if (controller.signal.aborted) return;
        setDefaultBackend(page.default_value_backend);
        if (!cursor) {
          setSecrets(page.secrets);
          setBackends(page.backends);
          setLoadedOnce(true);
        } else {
          setSecrets((prev) => {
            const merged = new Map(prev.map((item) => [item.name, item]));
            for (const item of page.secrets) merged.set(item.name, item);
            return [...merged.values()];
          });
        }
        setHasMore(page.has_more);
        setNextCursor(page.next_cursor ?? null);
      } catch (cause) {
        if (controller.signal.aborted) return;
        setError(
          cause instanceof Error
            ? cause.message
            : t("keychain.error.readFailed"),
        );
      } finally {
        if (abortRef.current === controller) {
          abortRef.current = null;
          setLoading(false);
          setLoadingMore(false);
        }
      }
    },
    [canManage],
  );

  // Demand-driven: only load when the Keychain view becomes active.
  useEffect(() => {
    if (!active || !canManage || loadedOnce) return;
    void loadSecrets();
  }, [active, canManage, loadedOnce, loadSecrets]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  const loadUsage = useCallback(async () => {
    if (!canManage) return;
    setUsageLoading(true);
    setUsageError("");
    try {
      const page = keychainReadResponseSchema.parse(
        await applicationCall("keychain.read", {
          collection: "usage",
          limit: 50,
        }),
      );
      setUsageRecords(page.recent_usage);
    } catch (cause) {
      setUsageError(
        cause instanceof Error
          ? cause.message
          : t("keychain.error.readUsageFailed"),
      );
    } finally {
      setUsageLoading(false);
    }
  }, [canManage]);

  const filteredSecrets = useMemo(() => {
    const keyword = query.trim().toLowerCase();
    return secrets.filter((item) => {
      if (scopeFilter !== "all" && item.scope_kind !== scopeFilter) return false;
      if (!keyword) return true;
      return (
        item.name.toLowerCase().includes(keyword) ||
        item.secret_ref.toLowerCase().includes(keyword) ||
        (item.scope_id ?? "").toLowerCase().includes(keyword)
      );
    });
  }, [query, scopeFilter, secrets]);

  const selectedSecret = useMemo(
    () => secrets.find((item) => item.name === selectedName) ?? null,
    [secrets, selectedName],
  );

  useEffect(() => {
    if (!selectedName && filteredSecrets.length > 0) {
      setSelectedName(filteredSecrets[0]!.name);
    } else if (
      selectedName &&
      !secrets.some((item) => item.name === selectedName)
    ) {
      setSelectedName(filteredSecrets[0]?.name ?? null);
      setMobileDetailOpen(false);
    }
  }, [filteredSecrets, secrets, selectedName]);

  const selectedUsage = useMemo(() => {
    if (!selectedSecret) return [];
    return usageRecords.filter((item) => item.name === selectedSecret.name);
  }, [selectedSecret, usageRecords]);

  const importableBackends = useMemo(
    () =>
      backends.filter(
        (b) => b.available !== false && b.supports_import,
      ),
    [backends],
  );

  const defaultBackendStatus = useMemo(
    () => backends.find((b) => b.id === defaultBackend) ?? backends[0] ?? null,
    [backends, defaultBackend],
  );

  async function copyText(text: string, notice: string) {
    try {
      await navigator.clipboard.writeText(text);
      onNotice?.(notice);
    } catch {
      onNotice?.(t("keychain.error.copyFailed"));
    }
  }

  const toolbarContent = canManage ? (
    <div className="keychain-toolbar-actions">
      {defaultBackendStatus && (
        <span
          className={`keychain-backend-badge${
            defaultBackendStatus.available === false ||
            defaultBackendStatus.writable === false
              ? " is-warn"
              : " is-ready"
          }`}
          title={defaultBackendStatus.detail}
        >
          <Lock size={12} aria-hidden="true" />
          <span>{secretBackendLabel(defaultBackendStatus.id)}</span>
        </span>
      )}
      <Tooltip label={t("keychain.action.refresh")}>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={t("keychain.action.refreshAria")}
          disabled={loading}
          onClick={() => void loadSecrets()}
        >
          <RefreshCw size={14} aria-hidden="true" />
        </Button>
      </Tooltip>
      {importableBackends.length > 0 && (
        <Button
          variant="ghost"
          size="sm"
          onClick={() => setImportOpen(true)}
        >
          <Download size={14} aria-hidden="true" />
          <span>{t("keychain.action.import")}</span>
        </Button>
      )}
      <Button
        variant="secondary"
        size="sm"
        onClick={() => setEditorMode({ kind: "create" })}
      >
        <Plus size={14} aria-hidden="true" />
        <span>{t("keychain.action.addSecret")}</span>
      </Button>
    </div>
  ) : null;

  if (!canManage) {
    return (
      <section
        className="keychain-workspace keychain-forbidden"
        aria-label={t("keychain.title")}
      >
        <div className="keychain-empty-state">
          <ShieldAlert size={28} aria-hidden="true" />
          <h3>{t("keychain.forbidden.title")}</h3>
          <p>{t("keychain.forbidden.desc")}</p>
        </div>
      </section>
    );
  }

  return (
    <section
      className={`keychain-workspace${
        mobileDetailOpen ? " is-mobile-detail" : ""
      }`}
      aria-label={t("keychain.title")}
    >
      {toolbarTarget ? createPortal(toolbarContent, toolbarTarget) : (
        <header className="keychain-header">
          <div className="keychain-header-title">
            <KeyRound size={16} aria-hidden="true" />
            <h2>{t("keychain.title")}</h2>
          </div>
          {toolbarContent}
        </header>
      )}

      {error && (
        <div className="keychain-error-banner" role="alert">
          <FieldError>{error}</FieldError>
        </div>
      )}

      <div className="keychain-body">
        <aside className="keychain-sidebar" aria-label={t("keychain.sidebar.aria")}>
          <search className="keychain-search-box">
            <Search size={14} aria-hidden="true" />
            <Input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t("keychain.sidebar.searchPlaceholder")}
              aria-label={t("keychain.sidebar.searchAria")}
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              className="border-0 bg-transparent shadow-none focus-visible:ring-0 px-0 h-full"
            />
          </search>

          <div
            className="keychain-filter-strip"
            role="group"
            aria-label={t("keychain.sidebar.filterAria")}
          >
            {SCOPE_FILTER_IDS.map((filterId) => (
              <Button
                key={filterId}
                type="button"
                variant="ghost"
                size="xs"
                className={`keychain-filter-pill${
                  scopeFilter === filterId ? " is-active" : ""
                }`}
                aria-pressed={scopeFilter === filterId}
                onClick={() => setScopeFilter(filterId)}
              >
                {filterId === "all"
                  ? t("keychain.scopeShort.all")
                  : secretScopeShortLabel(filterId)}
              </Button>
            ))}
          </div>

          <div className="keychain-list">
            {loading && secrets.length === 0 ? (
              <p className="keychain-list-status">{t("keychain.sidebar.loading")}</p>
            ) : filteredSecrets.length === 0 ? (
              <div className="keychain-list-empty">
                <p>
                  {secrets.length === 0
                    ? t("keychain.sidebar.empty")
                    : t("keychain.sidebar.noMatch")}
                </p>
                {secrets.length === 0 && (
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => setEditorMode({ kind: "create" })}
                  >
                    <Plus size={14} aria-hidden="true" />
                    {t("keychain.action.addFirstSecret")}
                  </Button>
                )}
              </div>
            ) : (
              filteredSecrets.map((secret) => {
                const selected = selectedSecret?.name === secret.name;
                return (
                  <Button
                    key={secret.name}
                    type="button"
                    variant="ghost"
                    className={`keychain-list-item${selected ? " is-selected" : ""}`}
                    aria-current={selected ? "true" : undefined}
                    onClick={() => {
                      setSelectedName(secret.name);
                      setMobileDetailOpen(true);
                    }}
                  >
                    <span className="keychain-item-icon" aria-hidden="true">
                      <KeyRound size={14} />
                    </span>
                    <span className="keychain-item-text">
                      <strong>{secret.name}</strong>
                      <small>
                        {secretScopeShortLabel(secret.scope_kind)} ·{" "}
                        {secretBackendLabel(secret.value_backend)}
                      </small>
                    </span>
                    <time className="keychain-item-time">
                      {formatSecretTime(secret.updated_at)}
                    </time>
                  </Button>
                );
              })
            )}

            {hasMore && nextCursor && (
              <div className="keychain-load-more">
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={loadingMore}
                  onClick={() => void loadSecrets(nextCursor)}
                >
                  {loadingMore
                    ? t("keychain.action.loading")
                    : t("keychain.action.loadMore")}
                </Button>
              </div>
            )}
          </div>
        </aside>

        <main className="keychain-detail" aria-label={t("keychain.detail.aria")}>
          {selectedSecret ? (
            <>
              <div className="keychain-detail-top">
                <Button
                  variant="ghost"
                  size="sm"
                  className="keychain-mobile-back"
                  onClick={() => setMobileDetailOpen(false)}
                >
                  <ChevronLeft size={15} aria-hidden="true" />
                  {t("keychain.action.list")}
                </Button>
                <div className="keychain-detail-title">
                  <span className="keychain-detail-icon" aria-hidden="true">
                    <KeyRound size={20} />
                  </span>
                  <div>
                    <h3>{selectedSecret.name}</h3>
                    <small>{secretScopeLabel(selectedSecret.scope_kind)}</small>
                  </div>
                </div>
                <div className="keychain-detail-actions">
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() =>
                      setEditorMode({ kind: "rotate", secret: selectedSecret })
                    }
                  >
                    {t("keychain.action.rotateValue")}
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => setDeleteTarget(selectedSecret)}
                  >
                    <Trash2 size={14} aria-hidden="true" />
                    {t("keychain.action.delete")}
                  </Button>
                </div>
              </div>

              <div className="keychain-trust-banner" role="note">
                <Lock size={14} aria-hidden="true" />
                <span>{t("keychain.detail.trustBanner")}</span>
              </div>

              <dl className="keychain-meta-card">
                <div className="keychain-meta-row">
                  <dt>{t("keychain.detail.aliasLabel")}</dt>
                  <dd>
                    <code>{selectedSecret.name}</code>
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      aria-label={t("keychain.action.copyAliasAria")}
                      onClick={() =>
                        void copyText(
                          selectedSecret.name,
                          t("keychain.notice.copiedAlias"),
                        )
                      }
                    >
                      <Copy size={13} aria-hidden="true" />
                    </Button>
                  </dd>
                </div>
                <div className="keychain-meta-row">
                  <dt>{t("keychain.detail.refLabel")}</dt>
                  <dd>
                    <code>{selectedSecret.secret_ref}</code>
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      aria-label={t("keychain.action.copyRefAria")}
                      onClick={() =>
                        void copyText(
                          selectedSecret.secret_ref,
                          t("keychain.notice.copiedRef"),
                        )
                      }
                    >
                      <Copy size={13} aria-hidden="true" />
                    </Button>
                  </dd>
                </div>
                <div className="keychain-meta-row">
                  <dt>{t("keychain.detail.scopeLabel")}</dt>
                  <dd>
                    <span>{secretScopeLabel(selectedSecret.scope_kind)}</span>
                    {selectedSecret.scope_id && (
                      <code className="keychain-scope-id">
                        {selectedSecret.scope_id}
                      </code>
                    )}
                  </dd>
                </div>
                <div className="keychain-meta-row">
                  <dt>{t("keychain.detail.backendLabel")}</dt>
                  <dd>{secretBackendLabel(selectedSecret.value_backend)}</dd>
                </div>
                <div className="keychain-meta-row">
                  <dt>{t("keychain.detail.createdAtLabel")}</dt>
                  <dd>{formatSecretTime(selectedSecret.created_at)}</dd>
                </div>
                <div className="keychain-meta-row">
                  <dt>{t("keychain.detail.updatedAtLabel")}</dt>
                  <dd>{formatSecretTime(selectedSecret.updated_at)}</dd>
                </div>
              </dl>

              <section
                className="keychain-usage-section"
                aria-label={t("keychain.detail.usageAria")}
              >
                <div className="keychain-usage-header">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="keychain-usage-toggle"
                    aria-expanded={usageOpen}
                    onClick={() => {
                      const next = !usageOpen;
                      setUsageOpen(next);
                      if (next && usageRecords.length === 0) {
                        void loadUsage();
                      }
                    }}
                  >
                    <History size={14} aria-hidden="true" />
                    <span>{t("keychain.detail.usageTitle")}</span>
                  </Button>
                  {usageOpen && (
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      aria-label={t("keychain.action.refreshUsageAria")}
                      disabled={usageLoading}
                      onClick={() => void loadUsage()}
                    >
                      <RefreshCw size={13} aria-hidden="true" />
                    </Button>
                  )}
                </div>

                {usageOpen && (
                  <div className="keychain-usage-body">
                    {usageError && <FieldError>{usageError}</FieldError>}
                    {usageLoading ? (
                      <p className="keychain-list-status">
                        {t("keychain.detail.usageLoading")}
                      </p>
                    ) : selectedUsage.length === 0 ? (
                      <p className="keychain-list-status">
                        {t("keychain.detail.usageEmpty")}
                      </p>
                    ) : (
                      <ul className="keychain-usage-list">
                        {selectedUsage.map((record, index) => (
                          <li key={`${record.used_at}-${index}`}>
                            <time>{formatSecretTime(record.used_at)}</time>
                            <span>
                              {record.target_id
                                ? t("keychain.detail.usageTarget", {
                                    id: record.target_id,
                                  })
                                : record.session_id
                                  ? t("keychain.detail.usageSession", {
                                      id: record.session_id,
                                    })
                                  : secretBackendLabel(record.value_backend)}
                            </span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}
              </section>
            </>
          ) : (
            <div className="keychain-empty-state">
              <KeyRound size={28} aria-hidden="true" />
              <h3>{t("keychain.detail.emptyTitle")}</h3>
              <p>{t("keychain.detail.emptyDesc")}</p>
            </div>
          )}
        </main>
      </div>

      {editorMode && (
        <SecretEditorDialog
          mode={editorMode}
          backends={backends}
          defaultBackend={defaultBackend}
          onClose={() => setEditorMode(null)}
          onSaved={(saved) => {
            setSecrets((prev) => {
              const next = prev.filter((item) => item.name !== saved.name);
              return [saved, ...next].sort((a, b) =>
                a.name.localeCompare(b.name),
              );
            });
            setSelectedName(saved.name);
            setMobileDetailOpen(true);
            setEditorMode(null);
            onNotice?.(
              editorMode.kind === "create"
                ? t("keychain.notice.created", { name: saved.name })
                : t("keychain.notice.rotated", { name: saved.name }),
            );
          }}
        />
      )}

      {importOpen && (
        <SecretImportDialog
          importableBackends={importableBackends}
          onClose={() => setImportOpen(false)}
          onImported={(saved) => {
            setSecrets((prev) => {
              const next = prev.filter((item) => item.name !== saved.name);
              return [saved, ...next].sort((a, b) =>
                a.name.localeCompare(b.name),
              );
            });
            setSelectedName(saved.name);
            setMobileDetailOpen(true);
            setImportOpen(false);
            onNotice?.(t("keychain.notice.imported", { name: saved.name }));
          }}
        />
      )}

      {deleteTarget && (
        <SecretDeleteDialog
          secret={deleteTarget}
          onClose={() => setDeleteTarget(null)}
          onDeleted={(name) => {
            setSecrets((prev) => prev.filter((item) => item.name !== name));
            setDeleteTarget(null);
            onNotice?.(t("keychain.notice.deleted", { name }));
          }}
        />
      )}
    </section>
  );
}

function SecretEditorDialog({
  mode,
  backends,
  defaultBackend,
  onClose,
  onSaved,
}: {
  mode: { kind: "create" } | { kind: "rotate"; secret: ManagedSecret };
  backends: readonly SecretBackendStatus[];
  defaultBackend: string;
  onClose(): void;
  onSaved(secret: ManagedSecret): void;
}) {
  const isRotate = mode.kind === "rotate";
  const writable = useMemo(() => writableBackends(backends), [backends]);
  const formId = useId();
  const aliasId = useId();
  const valueId = useId();
  const scopeIdField = useId();
  const backendIdField = useId();
  const toggleWarnId = useId();

  const [name, setName] = useState(isRotate ? mode.secret.name : "");
  const [value, setValue] = useState("");
  const [revealed, setRevealed] = useState(false);
  const [scopeKind, setScopeKind] = useState<SecretScopeKind>(
    isRotate ? mode.secret.scope_kind : "runtime",
  );
  const [scopeId, setScopeId] = useState(
    isRotate ? (mode.secret.scope_id ?? "") : "",
  );
  const [valueBackend, setValueBackend] = useState(
    isRotate
      ? mode.secret.value_backend
      : (writable.find((b) => b.id === defaultBackend)?.id ??
        writable[0]?.id ??
        defaultBackend),
  );
  const [scopeOptions, setScopeOptions] = useState<KeychainScopeOptionItem[]>([]);
  const [scopeLoading, setScopeLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (scopeKind === "runtime") {
      setScopeOptions([]);
      setScopeId("");
      return;
    }
    const controller = new AbortController();
    setScopeLoading(true);
    void applicationCall(
      "keychain.scope-options",
      { scopeKind, limit: 50 },
      { signal: controller.signal },
    )
      .then((raw) => keychainScopeOptionsResponseSchema.parse(raw))
      .then((page) => {
        if (controller.signal.aborted) return;
        setScopeOptions(page.items);
      })
      .catch(() => {
        if (!controller.signal.aborted) setScopeOptions([]);
      })
      .finally(() => {
        if (!controller.signal.aborted) setScopeLoading(false);
      });
    return () => controller.abort();
  }, [scopeKind]);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError("");
    const trimmedName = name.trim();
    if (!secretAliasRegex.test(trimmedName)) {
      setError(t("keychain.error.invalidAlias"));
      return;
    }
    if (!value) {
      setError(t("keychain.error.valueRequired"));
      return;
    }
    if (scopeKind !== "runtime" && !scopeId.trim()) {
      setError(t("keychain.error.scopeIdRequired"));
      return;
    }
    setSaving(true);
    const capturedValue = value;
    try {
      const saved = managedSecretSchema.parse(
        await applicationCall("keychain.put", {
          name: trimmedName,
          value: capturedValue,
          scopeKind,
          ...(scopeKind !== "runtime" ? { scopeId: scopeId.trim() } : {}),
          ...(valueBackend ? { valueBackend } : {}),
        }),
      );
      onSaved(saved);
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : t("keychain.error.saveFailed"),
      );
    } finally {
      setValue("");
      setRevealed(false);
      setSaving(false);
    }
  }

  return (
    <Dialog
      className="keychain-dialog"
      aria-labelledby={formId}
      size="md"
      onClose={onClose}
    >
      <DialogHeader>
        <DialogTitle id={formId}>
          {isRotate
            ? t("keychain.editor.rotateTitle", { name: mode.secret.name })
            : t("keychain.editor.createTitle")}
        </DialogTitle>
        <DialogClose aria-label={t("keychain.action.close")} onClick={onClose} />
      </DialogHeader>
      <form onSubmit={(event) => void handleSubmit(event)}>
        <DialogBody>
          <DialogDescription>{t("keychain.editor.description")}</DialogDescription>
          <div className="secret-field">
            <label htmlFor={aliasId}>{t("keychain.editor.aliasLabel")}</label>
            <Input
              id={aliasId}
              name="name"
              type="text"
              value={name}
              readOnly={isRotate}
              required
              autoFocus={!isRotate}
              placeholder={t("keychain.editor.aliasPlaceholder")}
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              onChange={(event) => {
                setName(event.target.value);
                if (error) setError("");
              }}
            />
          </div>

          <div className="secret-field">
            <label htmlFor={valueId}>
              {isRotate
                ? t("keychain.editor.newValueLabel")
                : t("keychain.editor.valueLabel")}
            </label>
            <div className="secret-password-row">
              <Input
                id={valueId}
                name="value"
                type={revealed ? "text" : "password"}
                value={value}
                required
                autoFocus={isRotate}
                placeholder={t("keychain.editor.valuePlaceholder")}
                autoComplete="new-password"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                onChange={(event) => {
                  setValue(event.target.value);
                  if (error) setError("");
                }}
              />
              <Button
                type="button"
                variant="secondary"
                size="sm"
                aria-pressed={revealed}
                aria-label={
                  revealed
                    ? t("keychain.action.hideValue")
                    : t("keychain.action.showValue")
                }
                aria-describedby={toggleWarnId}
                onClick={() => setRevealed((prev) => !prev)}
              >
                {revealed ? (
                  <EyeOff size={15} aria-hidden="true" />
                ) : (
                  <Eye size={15} aria-hidden="true" />
                )}
              </Button>
            </div>
            <span id={toggleWarnId} className="visually-hidden">
              {t("keychain.editor.revealWarning")}
            </span>
          </div>

          <fieldset className="secret-scope-fieldset">
            <legend>{t("keychain.detail.scopeLabel")}</legend>
            <div
              className="secret-scope-pills"
              role="group"
              aria-label={t("keychain.detail.scopeLabel")}
            >
              {(
                ["runtime", "context", "session", "execution_target"] as const
              ).map((kind) => (
                <Button
                  key={kind}
                  type="button"
                  variant="ghost"
                  size="xs"
                  aria-pressed={scopeKind === kind}
                  className={`secret-scope-pill${
                    scopeKind === kind ? " is-selected" : ""
                  }`}
                  onClick={() => setScopeKind(kind)}
                >
                  {secretScopeShortLabel(kind)}
                </Button>
              ))}
            </div>
          </fieldset>

          {scopeKind !== "runtime" && (
            <div className="secret-field">
              <label htmlFor={scopeIdField}>{t("keychain.editor.scopeIdLabel")}</label>
              {scopeOptions.length > 0 ? (
                <Select
                  id={scopeIdField}
                  value={scopeId}
                  onChange={(event) => setScopeId(event.target.value)}
                >
                  <option value="">
                    {scopeLoading
                      ? t("keychain.editor.scopeLoading")
                      : t("keychain.editor.scopeSelectPlaceholder")}
                  </option>
                  {scopeOptions.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.label} ({item.id})
                    </option>
                  ))}
                </Select>
              ) : (
                <Input
                  id={scopeIdField}
                  type="text"
                  value={scopeId}
                  placeholder={
                    scopeLoading
                      ? t("keychain.editor.scopeOptionsLoading")
                      : t("keychain.editor.scopeIdPlaceholder")
                  }
                  autoCorrect="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  onChange={(event) => setScopeId(event.target.value)}
                />
              )}
            </div>
          )}

          {writable.length > 1 && (
            <div className="secret-field">
              <label htmlFor={backendIdField}>
                {t("keychain.detail.backendLabel")}
              </label>
              <Select
                id={backendIdField}
                value={valueBackend}
                onChange={(event) => setValueBackend(event.target.value)}
              >
                {writable.map((backend) => (
                  <option key={backend.id} value={backend.id}>
                    {secretBackendLabel(backend.id)}
                  </option>
                ))}
              </Select>
            </div>
          )}

          {error && <FieldError>{error}</FieldError>}
        </DialogBody>
        <DialogFooter>
          <Button type="button" variant="secondary" onClick={onClose}>
            {t("keychain.action.cancel")}
          </Button>
          <Button type="submit" variant="primary" disabled={saving}>
            {saving
              ? t("keychain.action.saving")
              : t("keychain.action.saveSecurely")}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}

function SecretImportDialog({
  importableBackends,
  onClose,
  onImported,
}: {
  importableBackends: readonly SecretBackendStatus[];
  onClose(): void;
  onImported(secret: ManagedSecret): void;
}) {
  const titleId = useId();
  const [backend, setBackend] = useState(importableBackends[0]?.id ?? "");
  const [candidates, setCandidates] = useState<SecretImportCandidate[]>([]);
  const [loading, setLoading] = useState(false);
  const [importingName, setImportingName] = useState<string | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!backend) return;
    const controller = new AbortController();
    setLoading(true);
    setError("");
    void applicationCall(
      "keychain.read",
      { collection: "imports", backend, limit: 50 },
      { signal: controller.signal },
    )
      .then((raw) => keychainReadResponseSchema.parse(raw))
      .then((page) => {
        if (!controller.signal.aborted) {
          setCandidates(page.import_candidates);
        }
      })
      .catch((cause) => {
        if (!controller.signal.aborted) {
          setError(
            cause instanceof Error
              ? cause.message
              : t("keychain.error.scanImportsFailed"),
          );
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [backend]);

  async function importCandidate(candidate: SecretImportCandidate) {
    setImportingName(candidate.name);
    setError("");
    try {
      const saved = managedSecretSchema.parse(
        await applicationCall("keychain.import", {
          name: candidate.name,
          scopeKind: "runtime",
          valueBackend: candidate.value_backend,
        }),
      );
      onImported(saved);
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : t("keychain.error.importFailed"),
      );
    } finally {
      setImportingName(null);
    }
  }

  return (
    <Dialog
      className="keychain-dialog"
      aria-labelledby={titleId}
      size="md"
      onClose={onClose}
    >
      <DialogHeader>
        <DialogTitle id={titleId}>{t("keychain.import.title")}</DialogTitle>
        <DialogClose aria-label={t("keychain.action.close")} onClick={onClose} />
      </DialogHeader>
      <DialogBody>
        <DialogDescription>{t("keychain.import.description")}</DialogDescription>
        {importableBackends.length > 1 && (
          <div className="secret-field">
            <label htmlFor={`${titleId}-backend`}>
              {t("keychain.import.sourceBackendLabel")}
            </label>
            <Select
              id={`${titleId}-backend`}
              value={backend}
              onChange={(event) => setBackend(event.target.value)}
            >
              {importableBackends.map((item) => (
                <option key={item.id} value={item.id}>
                  {secretBackendLabel(item.id)}
                </option>
              ))}
            </Select>
          </div>
        )}
        {error && <FieldError>{error}</FieldError>}
        <div className="keychain-import-list">
          {loading ? (
            <p className="keychain-list-status">{t("keychain.import.loading")}</p>
          ) : candidates.length === 0 ? (
            <p className="keychain-list-status">{t("keychain.import.empty")}</p>
          ) : (
            candidates.map((candidate) => (
              <div key={candidate.name} className="keychain-import-row">
                <code>{candidate.name}</code>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={importingName !== null}
                  onClick={() => void importCandidate(candidate)}
                >
                  {importingName === candidate.name
                    ? t("keychain.action.importing")
                    : t("keychain.action.import")}
                </Button>
              </div>
            ))
          )}
        </div>
      </DialogBody>
      <DialogFooter>
        <Button variant="secondary" onClick={onClose}>
          {t("keychain.action.close")}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

function SecretDeleteDialog({
  secret,
  onClose,
  onDeleted,
}: {
  secret: ManagedSecret;
  onClose(): void;
  onDeleted(name: string): void;
}) {
  const titleId = useId();
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState("");

  async function confirmDelete() {
    setDeleting(true);
    setError("");
    try {
      keychainDeleteResponseSchema.parse(
        await applicationCall("keychain.delete", { name: secret.name }),
      );
      onDeleted(secret.name);
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : t("keychain.error.deleteFailed"),
      );
    } finally {
      setDeleting(false);
    }
  }

  return (
    <Dialog
      className="keychain-dialog"
      aria-labelledby={titleId}
      size="sm"
      onClose={onClose}
    >
      <DialogHeader>
        <DialogTitle id={titleId}>
          {t("keychain.delete.title", { name: secret.name })}
        </DialogTitle>
        <DialogClose aria-label={t("keychain.action.close")} onClick={onClose} />
      </DialogHeader>
      <DialogBody>
        <DialogDescription>
          {secretScopeDeleteImpact(secret.scope_kind)}
        </DialogDescription>
        <div className="keychain-delete-warning" role="note">
          <ShieldAlert size={14} aria-hidden="true" />
          <span>{t("keychain.delete.warning")}</span>
        </div>
        {error && <FieldError>{error}</FieldError>}
      </DialogBody>
      <DialogFooter>
        <Button
          variant="secondary"
          autoFocus
          disabled={deleting}
          onClick={onClose}
        >
          {t("keychain.action.cancel")}
        </Button>
        <Button
          variant="destructive"
          disabled={deleting}
          onClick={() => void confirmDelete()}
        >
          {deleting
            ? t("keychain.action.deleting")
            : t("keychain.action.confirmDelete")}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
