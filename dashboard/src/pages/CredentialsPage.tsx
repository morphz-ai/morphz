import {
  CheckCircle2,
  FileKey2,
  HardDrive,
  KeyRound,
  RefreshCw,
  RotateCw,
  ShieldCheck,
  Trash2,
  TriangleAlert,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import type { DashboardApiClient } from '../api/client'
import { formatAgo, shortId } from '../app/presentation'

type SecretScopeKind = 'runtime' | 'context' | 'session' | 'objective' | 'execution_target'

interface ManagedSecret {
  name: string
  secret_ref: string
  scope_kind: SecretScopeKind
  scope_id?: string
  value_backend: string
  created_at: string
  updated_at: string
}

interface SecretBackendStatus {
  id: string
  storage_kind: string
  available: boolean | null
  writable: boolean | null
  checked?: boolean
  supports_import: boolean
  detail: string
}

interface SecretImportCandidate {
  name: string
  value_backend: string
}

interface SecretUseAuditRecord {
  name: string
  secret_ref: string
  value_backend: string
  context_id?: string
  session_id?: string
  objective_id?: string
  target_id?: string
  used_at: string
}

interface SecretCatalogResponse {
  has_more: boolean
  next_cursor: string | null
  backends_has_more?: boolean
  backends_next_cursor?: string | null
  secrets: ManagedSecret[]
  default_value_backend: string
  backends: SecretBackendStatus[]
  import_candidates: SecretImportCandidate[]
  recent_usage: SecretUseAuditRecord[]
}

interface SecretScopeOptions {
  has_more: boolean
  next_cursor: string | null
  contexts: Array<{ id: string; title: string; status: string }>
  sessions: Array<{ id: string; context_id: string; title: string; status: string }>
  objectives: Array<{ id: string; context_id: string; stated_objective: string; status: string }>
  execution_targets: Array<{ id: string; name: string; kind: string; status: string }>
}

interface CredentialsPageProps {
  api: DashboardApiClient
  contextId: string
  principalId: string
}

const EMPTY_CATALOG: SecretCatalogResponse = {
  has_more: false,
  next_cursor: null,
  secrets: [],
  default_value_backend: '',
  backends: [],
  import_candidates: [],
  recent_usage: [],
}

const EMPTY_SCOPES: SecretScopeOptions = {
  has_more: false,
  next_cursor: null,
  contexts: [],
  sessions: [],
  objectives: [],
  execution_targets: [],
}

function mergeRows<T>(before: T[], rows: T[], key: (row: T) => string) {
  return [...new Map([...before, ...rows].map(row => [key(row), row])).values()]
}

export function CredentialsPage({ api, contextId, principalId }: CredentialsPageProps) {
  const { t } = useTranslation()
  const [catalog, setCatalog] = useState<SecretCatalogResponse>(EMPTY_CATALOG)
  const [scopeOptions, setScopeOptions] = useState<SecretScopeOptions>(EMPTY_SCOPES)
  const [mode, setMode] = useState<'store' | 'import'>('store')
  const [name, setName] = useState('')
  const [value, setValue] = useState('')
  const [backend, setBackend] = useState('')
  const [scopeKind, setScopeKind] = useState<SecretScopeKind>('runtime')
  const [scopeId, setScopeId] = useState('')
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [scopeBusy, setScopeBusy] = useState(false)
  const scopeSequence = useRef(0)

  const catalogSequence = useRef(0)
  const collectionSequences = useRef({ imports: 0, backends: 0, usage: 0 })
  const auditSection = useRef<HTMLElement>(null)
  const [usageLoaded, setUsageLoaded] = useState(false)
  const [importsLoaded, setImportsLoaded] = useState(false)
  const [importBusy, setImportBusy] = useState(false)
  const usageRequested = useRef(false)
  const invalidateCatalogReads = useCallback(() => {
    catalogSequence.current++
    collectionSequences.current.imports++
    collectionSequences.current.backends++
    collectionSequences.current.usage++
  }, [])
  const invalidateImportReads = useCallback(() => {
    collectionSequences.current.imports++
  }, [])

  const [importPage, setImportPage] = useState({ has_more: false, next_cursor: null as string | null })
  const refresh = useCallback(
    async (cursor = '') => {
      const sequence = ++catalogSequence.current
      setLoading(true)
      try {
        const params = new URLSearchParams({ limit: '50' })
        if (cursor) params.set('cursor', cursor)
        const next = await api.get<SecretCatalogResponse>(`/api/admin/secrets?${params}`)
        if (sequence !== catalogSequence.current) return
        if (
          next.secrets.length > 50 ||
          next.has_more !== Boolean(next.next_cursor) ||
          (next.has_more && next.next_cursor === cursor)
        )
          throw new Error('Secret continuation did not advance')
        setCatalog(before => ({
          ...before,
          ...next,
          secrets: cursor ? mergeRows(before.secrets, next.secrets, row => row.name) : next.secrets,
          backends: cursor ? before.backends : next.backends,
          import_candidates: before.import_candidates,
          recent_usage: before.recent_usage,
        }))
        if (!cursor) setBackend(current => current || next.default_value_backend || next.backends[0]?.id || '')
        setError('')
      } catch (reason) {
        if (sequence === catalogSequence.current) setError(reason instanceof Error ? reason.message : String(reason))
      } finally {
        if (sequence === catalogSequence.current) setLoading(false)
      }
    },
    [api],
  )

  const loadCollection = useCallback(
    async (collection: 'imports' | 'backends' | 'usage', cursor = '', importBackend = '') => {
      const sequence = ++collectionSequences.current[collection]
      const params = new URLSearchParams({ collection, limit: '50' })
      if (collection === 'imports') {
        if (!importBackend) return
        params.set('backend', importBackend)
      }
      if (cursor) params.set('cursor', cursor)
      if (collection === 'imports') setImportBusy(true)
      try {
        const next = await api.get<SecretCatalogResponse>(`/api/admin/secrets?${params}`)
        if (sequence !== collectionSequences.current[collection]) return
        if (next.has_more && (!next.next_cursor || next.next_cursor === cursor))
          throw new Error('Secret collection continuation did not advance')
        if (collection === 'imports') {
          setCatalog(before => ({
            ...before,
            import_candidates: cursor
              ? mergeRows(before.import_candidates, next.import_candidates, row => `${row.value_backend}:${row.name}`)
              : next.import_candidates,
          }))
          setImportPage({ has_more: next.has_more, next_cursor: next.next_cursor })
          setImportsLoaded(true)
        } else if (collection === 'backends') {
          setCatalog(before => ({
            ...before,
            backends: mergeRows(before.backends, next.backends, row => row.id),
            backends_has_more: next.has_more,
            backends_next_cursor: next.next_cursor,
          }))
        } else {
          setCatalog(before => ({ ...before, recent_usage: next.recent_usage }))
          setUsageLoaded(true)
        }
        setError('')
      } catch (reason) {
        if (sequence === collectionSequences.current[collection])
          setError(reason instanceof Error ? reason.message : String(reason))
      } finally {
        if (collection === 'imports' && sequence === collectionSequences.current.imports) setImportBusy(false)
      }
    },
    [api],
  )

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void refresh()
    }, 0)
    return () => {
      window.clearTimeout(timer)
      invalidateCatalogReads()
    }
  }, [refresh, invalidateCatalogReads])
  const importSupported = catalog.backends.find(item => item.id === backend)?.supports_import ?? false
  useEffect(() => {
    const sequence = ++collectionSequences.current.imports
    if (mode !== 'import' || !backend) return
    const timer = window.setTimeout(() => {
      if (sequence !== collectionSequences.current.imports) return
      setCatalog(before => ({ ...before, import_candidates: [] }))
      setImportPage({ has_more: false, next_cursor: null })
      setImportsLoaded(false)
      setImportBusy(false)
      if (importSupported) void loadCollection('imports', '', backend)
    }, 0)
    return () => {
      window.clearTimeout(timer)
      invalidateImportReads()
    }
  }, [mode, backend, importSupported, loadCollection, invalidateImportReads])
  useEffect(() => {
    const element = auditSection.current
    if (!element || loading || usageLoaded || usageRequested.current) return
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) {
        observer.disconnect()
        usageRequested.current = true
        void loadCollection('usage')
      }
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [loading, usageLoaded, loadCollection])

  const loadScopePage = useCallback(
    async (cursor = '') => {
      if (scopeKind === 'runtime') return
      const sequence = ++scopeSequence.current
      const params = new URLSearchParams({ scope_kind: scopeKind, limit: '50', principal_id: principalId })
      if (scopeKind === 'session' || scopeKind === 'objective') params.set('context_id', contextId)
      if (cursor) params.set('cursor', cursor)
      setScopeBusy(true)
      try {
        const page = await api.get<SecretScopeOptions>(`/api/admin/secrets/scope-options?${params}`)
        if (sequence !== scopeSequence.current) return
        if (page.has_more && (!page.next_cursor || page.next_cursor === cursor))
          throw new Error('Scope continuation did not advance')
        const merge = <T extends { id: string }>(before: T[], rows: T[]) => [
          ...new Map([...before, ...rows].map(row => [row.id, row])).values(),
        ]
        setScopeOptions(before =>
          !cursor
            ? page
            : {
                ...page,
                contexts: merge(before.contexts, page.contexts),
                sessions: merge(before.sessions, page.sessions),
                objectives: merge(before.objectives, page.objectives),
                execution_targets: merge(before.execution_targets, page.execution_targets),
              },
        )
      } catch (reason) {
        if (sequence === scopeSequence.current) setError(reason instanceof Error ? reason.message : String(reason))
      } finally {
        if (sequence === scopeSequence.current) setScopeBusy(false)
      }
    },
    [api, contextId, principalId, scopeKind],
  )

  const invalidateScopeReads = useCallback(() => {
    scopeSequence.current++
  }, [])
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setScopeOptions(EMPTY_SCOPES)
      void loadScopePage()
    }, 0)
    return () => {
      window.clearTimeout(timer)
      invalidateScopeReads()
    }
  }, [loadScopePage, invalidateScopeReads])

  const availableImportCandidates = useMemo(
    () => catalog.import_candidates.filter(candidate => !backend || candidate.value_backend === backend),
    [backend, catalog.import_candidates],
  )

  const selectedScopeOptions = useMemo(() => {
    switch (scopeKind) {
      case 'context':
        return scopeOptions.contexts.map(item => ({
          id: item.id,
          label: `${item.title} · ${shortId(item.id)} · ${t(`credentials.states.${item.status}`, { defaultValue: item.status })}`,
        }))
      case 'session':
        return scopeOptions.sessions.map(item => ({
          id: item.id,
          label: `${item.title} · ${shortId(item.id)} · ${shortId(item.context_id)}`,
        }))
      case 'objective':
        return scopeOptions.objectives.map(item => ({
          id: item.id,
          label: `${item.stated_objective} · ${shortId(item.id)}`,
        }))
      case 'execution_target':
        return scopeOptions.execution_targets.map(item => ({
          id: item.id,
          label: `${item.name} · ${item.kind} · ${shortId(item.id)}`,
        }))
      default:
        return []
    }
  }, [scopeKind, scopeOptions, t])

  useEffect(() => {
    const timer = window.setTimeout(() => {
      if (scopeKind === 'runtime') {
        setScopeId('')
        return
      }
      if (!scopeId) {
        setScopeId(selectedScopeOptions[0]?.id ?? '')
      }
    }, 0)
    return () => window.clearTimeout(timer)
  }, [scopeId, scopeKind, selectedScopeOptions])

  useEffect(() => {
    if (mode !== 'import') return
    const timer = window.setTimeout(() => {
      const selected =
        availableImportCandidates.find(candidate => candidate.name === name) ?? availableImportCandidates[0]
      setName(selected?.name ?? '')
      if (selected) setBackend(selected.value_backend)
      setValue('')
    }, 0)
    return () => window.clearTimeout(timer)
  }, [availableImportCandidates, mode, name])

  const submit = async () => {
    setBusy(true)
    setError('')
    try {
      const payload = {
        name: name.trim(),
        scope_kind: scopeKind,
        scope_id: scopeKind === 'runtime' ? undefined : scopeId,
        value_backend: backend,
      }
      const receipt =
        mode === 'import'
          ? await api.command<ManagedSecret>('/api/admin/secrets/import', 'POST', payload)
          : await api.command<ManagedSecret>('/api/admin/secrets', 'POST', { ...payload, value })
      if (
        !receipt ||
        receipt.name !== payload.name ||
        typeof receipt.secret_ref !== 'string' ||
        typeof receipt.updated_at !== 'string'
      )
        throw new Error('Secret command receipt is invalid; the outcome must be checked before retrying')
      catalogSequence.current++
      collectionSequences.current.imports++
      setCatalog(before => ({
        ...before,
        secrets: mergeRows(before.secrets, [receipt], row => row.name),
        import_candidates: before.import_candidates.filter(row => row.name !== receipt.name),
      }))
      setName('')
      setValue('')
      setLoading(false)
      setImportBusy(false)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setBusy(false)
    }
  }

  const revoke = async (secretName: string) => {
    setBusy(true)
    setError('')
    try {
      const receipt = await api.command<{ deleted: boolean }>(
        `/api/admin/secrets/${encodeURIComponent(secretName)}`,
        'DELETE',
      )
      if (!receipt || typeof receipt.deleted !== 'boolean')
        throw new Error('Secret deletion receipt is invalid; check the outcome before retrying')
      catalogSequence.current++
      setCatalog(before => ({ ...before, secrets: before.secrets.filter(row => row.name !== secretName) }))
      setLoading(false)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      setBusy(false)
    }
  }

  const rotate = (secret: ManagedSecret) => {
    setMode('store')
    setName(secret.name)
    setValue('')
    setBackend(secret.value_backend)
    setScopeKind(secret.scope_kind)
    setScopeId(secret.scope_id ?? '')
    window.scrollTo({ top: 0, behavior: 'smooth' })
  }

  const backendLabel = (item: SecretBackendStatus) =>
    t(`credentials.backends.${item.storage_kind}`, { defaultValue: item.id })
  const selectedBackend = catalog.backends.find(item => item.id === backend)

  return (
    <section className="credentials-view">
      <header className="workspace-heading">
        <div>
          <span>{t('credentials.eyebrow').toUpperCase()}</span>
          <h1>{t('credentials.heading')}</h1>
          <p>{t('credentials.description')}</p>
        </div>
        <button
          type="button"
          onClick={() => {
            void refresh()
            if (mode === 'import' && importSupported) void loadCollection('imports', '', backend)
            const rect = auditSection.current?.getBoundingClientRect()
            if (rect && rect.top < window.innerHeight && rect.bottom > 0) {
              usageRequested.current = true
              void loadCollection('usage')
            }
          }}
        >
          <RefreshCw size={14} /> {t('credentials.refresh')}
        </button>
      </header>

      <section className="credential-backends">
        <header>
          <span>
            <HardDrive size={15} /> {t('credentials.valueBackends')}
          </span>
          <small>{t('credentials.backendChoiceHint')}</small>
        </header>
        <div>
          {catalog.backends.map(item => (
            <article
              className={item.id === backend ? 'is-selected' : ''}
              key={item.id}
              onClick={() => setBackend(item.id)}
              onKeyDown={event => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault()
                  setBackend(item.id)
                }
              }}
              role="button"
              tabIndex={0}
            >
              <span
                className={item.available === null ? undefined : item.available ? 'is-available' : 'is-unavailable'}
              >
                {item.available === null ? (
                  <HardDrive size={15} />
                ) : item.available ? (
                  <CheckCircle2 size={15} />
                ) : (
                  <TriangleAlert size={15} />
                )}
              </span>
              <div>
                <strong>{backendLabel(item)}</strong>
                <code>{item.id}</code>
                <p>{item.detail}</p>
              </div>
              <em>
                {item.available === null
                  ? t('credentials.notChecked')
                  : item.available
                    ? t('credentials.available')
                    : t('credentials.unavailable')}
              </em>
            </article>
          ))}
        </div>
        {catalog.backends_has_more && (
          <button
            className="history-more"
            type="button"
            onClick={() => void loadCollection('backends', catalog.backends_next_cursor ?? '')}
          >
            {t('header.loadMorePrincipals')}
          </button>
        )}
      </section>

      <section className="credential-editor">
        <header>
          <div>
            <span>
              <KeyRound size={15} /> {t('credentials.editor')}
            </span>
            <small>{t('credentials.writeOnly')}</small>
          </div>
          <nav aria-label={t('credentials.mode')}>
            <button className={mode === 'store' ? 'is-active' : ''} type="button" onClick={() => setMode('store')}>
              {t('credentials.storeNew')}
            </button>
            <button className={mode === 'import' ? 'is-active' : ''} type="button" onClick={() => setMode('import')}>
              {t('credentials.importExisting')}
            </button>
          </nav>
        </header>
        <div className="credential-editor-grid">
          <label>
            <span>{t('credentials.valueBackend')}</span>
            <select value={backend} onChange={event => setBackend(event.target.value)}>
              {catalog.backends.map(item => (
                <option key={item.id} value={item.id}>
                  {backendLabel(item)}
                  {item.available === false ? ` · ${t('credentials.unavailable')}` : ''}
                </option>
              ))}
            </select>
          </label>
          <label>
            <span>{t('credentials.alias')}</span>
            {mode === 'import' ? (
              <select value={name} onChange={event => setName(event.target.value)}>
                {availableImportCandidates.map(candidate => (
                  <option key={`${candidate.value_backend}:${candidate.name}`} value={candidate.name}>
                    {candidate.name}
                  </option>
                ))}
              </select>
            ) : (
              <input
                autoComplete="off"
                placeholder="SERVICE_API_TOKEN"
                value={name}
                onChange={event => setName(event.target.value.toUpperCase())}
              />
            )}
          </label>
          {mode === 'store' && (
            <label className="credential-value-field">
              <span>{t('credentials.value')}</span>
              <textarea
                autoComplete="new-password"
                rows={5}
                spellCheck={false}
                value={value}
                onChange={event => setValue(event.target.value)}
              />
              <small>{t('credentials.valueFormatHint')}</small>
            </label>
          )}
          <label>
            <span>{t('credentials.scope')}</span>
            <select
              value={scopeKind}
              onChange={event => {
                setScopeId('')
                setScopeKind(event.target.value as SecretScopeKind)
              }}
            >
              {(['runtime', 'context', 'session', 'objective', 'execution_target'] as SecretScopeKind[]).map(scope => (
                <option key={scope} value={scope}>
                  {t(`runtime.secretScopes.${scope}`)}
                </option>
              ))}
            </select>
          </label>
          {scopeKind !== 'runtime' && (
            <label className="credential-scope-entity">
              <span>{t('credentials.scopeEntity')}</span>
              <select
                title={selectedScopeOptions.find(item => item.id === scopeId)?.label}
                value={scopeId}
                onChange={event => setScopeId(event.target.value)}
              >
                {scopeId && !selectedScopeOptions.some(item => item.id === scopeId) && (
                  <option value={scopeId}>{scopeId}</option>
                )}
                {selectedScopeOptions.map(item => (
                  <option key={item.id} value={item.id}>
                    {item.label}
                  </option>
                ))}
              </select>
              {scopeOptions.has_more && (
                <button
                  className="history-more"
                  type="button"
                  disabled={scopeBusy}
                  onClick={() => void loadScopePage(scopeOptions.next_cursor ?? '')}
                >
                  {t('header.loadMorePrincipals')}
                </button>
              )}
              {scopeId && <code title={scopeId}>{scopeId}</code>}
            </label>
          )}
        </div>
        {mode === 'import' && importPage.has_more && (
          <button
            className="history-more"
            type="button"
            disabled={importBusy}
            onClick={() => void loadCollection('imports', importPage.next_cursor ?? '', backend)}
          >
            {t('header.loadMorePrincipals')}
          </button>
        )}
        {mode === 'import' &&
          importsLoaded &&
          !importBusy &&
          !importPage.has_more &&
          availableImportCandidates.length === 0 && (
            <p className="credential-empty-note">{t('credentials.noImportCandidates')}</p>
          )}
        {backend === 'morphz_env_file' && (
          <p className="credential-plaintext-warning">
            <TriangleAlert size={14} /> {t('credentials.plaintextWarning')}
          </p>
        )}
        {error && <p className="managed-secret-error">{error}</p>}
        <footer>
          <button
            className="credential-primary-action"
            disabled={
              busy ||
              !backend ||
              !selectedBackend ||
              selectedBackend.available === false ||
              selectedBackend.writable === false ||
              !name.trim() ||
              (mode === 'store' && !value) ||
              (scopeKind !== 'runtime' && !scopeId)
            }
            type="button"
            onClick={() => void submit()}
          >
            <ShieldCheck size={14} />
            {busy ? t('runtime.saving') : mode === 'import' ? t('credentials.import') : t('runtime.saveSecret')}
          </button>
        </footer>
      </section>

      <section className="credential-catalog">
        <header>
          <span>
            <FileKey2 size={15} /> {t('credentials.catalog')}
          </span>
          <b>{catalog.secrets.length}</b>
        </header>
        <div>
          {catalog.secrets.map(secret => (
            <article key={secret.name}>
              <div>
                <strong>{secret.name}</strong>
                <code>{secret.secret_ref}</code>
              </div>
              <span>
                {t(`runtime.secretScopes.${secret.scope_kind}`)}
                {secret.scope_id ? ` · ${shortId(secret.scope_id)}` : ''}
              </span>
              <small>
                {secret.value_backend} · {formatAgo(secret.updated_at, t)}
              </small>
              <nav>
                <button type="button" title={t('credentials.rotate')} onClick={() => rotate(secret)}>
                  <RotateCw size={13} />
                </button>
                <button type="button" title={t('runtime.revoke')} onClick={() => void revoke(secret.name)}>
                  <Trash2 size={13} />
                </button>
              </nav>
            </article>
          ))}
          {!loading && catalog.secrets.length === 0 && <p>{t('runtime.noSecrets')}</p>}
          {catalog.has_more && (
            <button
              className="history-more"
              type="button"
              disabled={loading}
              onClick={() => void refresh(catalog.next_cursor ?? '')}
            >
              {t('header.loadMorePrincipals')}
            </button>
          )}
        </div>
      </section>

      <section className="credential-audit" ref={auditSection}>
        <header>
          <span>
            <ShieldCheck size={15} /> {t('credentials.recentUsage')}
          </span>
          <small>{t('credentials.auditHint')}</small>
        </header>
        <div>
          {catalog.recent_usage.map((record, index) => (
            <article key={`${record.used_at}:${record.name}:${index}`}>
              <strong>{record.name}</strong>
              <span>
                {record.context_id
                  ? `${t('runtime.secretScopes.context')} ${shortId(record.context_id)}`
                  : t('runtime.secretScopes.runtime')}
              </span>
              <span>
                {record.session_id ? `${t('runtime.secretScopes.session')} ${shortId(record.session_id)}` : '—'}
              </span>
              <small>{formatAgo(record.used_at, t)}</small>
            </article>
          ))}
          {usageLoaded && catalog.recent_usage.length === 0 && <p>{t('credentials.noUsage')}</p>}
        </div>
      </section>
    </section>
  )
}
