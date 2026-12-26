import type { TFunction } from 'i18next'
import { presentIoMessage, type IoEntry, type IoValue } from '../app/sessionIo'
import { MessageMarkdown } from './MessageMarkdown'

const MAX_RENDER_DEPTH = 6
const MAX_RENDER_ITEMS = 50
const COMPACT_ID_KEYS = new Set([
  'index',
  'id',
  'ref',
  'key',
  'code',
  'step',
  'name',
  'label',
  'type',
  'kind',
  'role',
  'status',
])

function isShortPrimitive(value: IoValue, maxLength = 60): boolean {
  switch (value.kind) {
    case 'null':
    case 'boolean':
      return true
    case 'number':
      return value.lexeme.length <= maxLength
    case 'string':
      return value.value.length <= maxLength && !value.value.includes('\n') && !value.value.includes('\r')
    case 'array':
    case 'object':
      return false
  }
}

function scalarDisplayText(value: IoValue): string {
  switch (value.kind) {
    case 'null': return 'null'
    case 'boolean': return String(value.value)
    case 'number': return value.lexeme
    case 'string': return value.value
    default: return ''
  }
}

function isSubsectionValue(value: IoValue): boolean {
  if (value.kind === 'object') return value.entries.length > 0
  if (value.kind === 'array') return value.items.some(item => item.kind === 'object' || item.kind === 'array')
  return false
}

function compactObjectPair(value: IoValue): { idKey: string; idDisplay: string; valDisplay: string } | null {
  if (value.kind !== 'object' || value.entries.length !== 2) return null
  const [first, second] = value.entries
  if (
    COMPACT_ID_KEYS.has(first.key)
    && isShortPrimitive(first.value, 48)
    && second.value.kind !== 'object'
    && second.value.kind !== 'array'
  ) {
    return {
      idKey: first.key,
      idDisplay: scalarDisplayText(first.value),
      valDisplay: scalarDisplayText(second.value),
    }
  }
  if (
    COMPACT_ID_KEYS.has(second.key)
    && isShortPrimitive(second.value, 48)
    && first.value.kind !== 'object'
    && first.value.kind !== 'array'
  ) {
    return {
      idKey: second.key,
      idDisplay: scalarDisplayText(second.value),
      valDisplay: scalarDisplayText(first.value),
    }
  }
  return null
}

function truncatedLabel(count: number, t?: TFunction): string {
  return t
    ? t('sessionIo.truncatedItems', { count })
    : `其余 ${count} 项已省略，展开原始 JSON 查看完整内容`
}

function extractSingleCompactProse(entries: IoEntry[], depth = 0): string | null {
  if (depth > 4 || entries.length !== 1) return null
  const [{ value }] = entries
  if (value.kind === 'string') return value.value.trim() ? value.value : null
  if (value.kind === 'object') return extractSingleCompactProse(value.entries, depth + 1)
  return null
}

function IoScalar({ value }: { value: Extract<IoValue, { kind: 'null' | 'boolean' | 'number' | 'string' }> }) {
  switch (value.kind) {
    case 'null':
      return <code className="session-io-null">null</code>
    case 'boolean':
      return <code className="session-io-boolean">{String(value.value)}</code>
    case 'number':
      return <code className="session-io-number">{value.lexeme}</code>
    case 'string':
      return <span className="session-io-string">{value.value}</span>
  }
}

function IoValueView({
  value,
  depth,
  t,
}: {
  value: IoValue
  depth: number
  t?: TFunction
}) {
  if (value.kind === 'null' || value.kind === 'boolean' || value.kind === 'number' || value.kind === 'string') {
    return <IoScalar value={value} />
  }

  if (depth >= MAX_RENDER_DEPTH) {
    const remaining = value.kind === 'array' ? value.items.length : value.entries.length
    return (
      <span className="session-io-truncated">
        {truncatedLabel(remaining, t)}
      </span>
    )
  }

  if (value.kind === 'array') {
    if (value.items.length === 0) {
      return <code className="session-io-empty">{t ? t('sessionIo.emptyArray') : '[]'}</code>
    }
    const allShortPrimitives =
      value.items.length <= 20 && value.items.every(item => isShortPrimitive(item, 60))
    if (allShortPrimitives) {
      return (
        <span className="session-io-chip-list">
          {value.items.map((item, index) => (
            <span className="session-io-chip" key={index}>
              <IoValueView value={item} depth={depth + 1} t={t} />
            </span>
          ))}
        </span>
      )
    }

    const visibleItems = value.items.slice(0, MAX_RENDER_ITEMS)
    const omitted = value.items.length - visibleItems.length
    return (
      <div className="session-io-list-wrap">
        <ul className="session-io-list">
          {visibleItems.map((item, index) => {
            const pair = compactObjectPair(item)
            if (pair) {
              return (
                <li className="session-io-compact-item" key={index}>
                  <code title={pair.idKey}>{pair.idDisplay}</code>
                  <span className="session-io-string">{pair.valDisplay}</span>
                </li>
              )
            }
            return (
              <li className="session-io-item-card" key={index}>
                <IoValueView value={item} depth={depth + 1} t={t} />
              </li>
            )
          })}
        </ul>
        {omitted > 0 && (
          <p className="session-io-truncated">{truncatedLabel(omitted, t)}</p>
        )}
      </div>
    )
  }

  if (value.entries.length === 0) {
    return <code className="session-io-empty">{t ? t('sessionIo.emptyObject') : '{}'}</code>
  }

  return <IoEntriesView entries={value.entries} depth={depth + 1} t={t} />
}

function IoEntriesView({
  entries,
  depth,
  t,
}: {
  entries: IoEntry[]
  depth: number
  t?: TFunction
}) {
  if (entries.length === 0) {
    return <code className="session-io-empty">{t ? t('sessionIo.emptyObject') : '{}'}</code>
  }
  if (depth >= MAX_RENDER_DEPTH) {
    return <span className="session-io-truncated">{truncatedLabel(entries.length, t)}</span>
  }

  const visibleEntries = entries.slice(0, MAX_RENDER_ITEMS)
  const omitted = entries.length - visibleEntries.length

  if (depth === 0) {
    return (
      <div className="session-io-sections">
        {visibleEntries.map(entry => {
          if (isSubsectionValue(entry.value)) {
            return (
              <div className="session-io-section" key={entry.key}>
                <span className="session-io-section-key">{entry.key}</span>
                <div className="session-io-section-body">
                  <IoValueView value={entry.value} depth={depth + 1} t={t} />
                </div>
              </div>
            )
          }
          return (
            <dl className="session-io-kv" key={entry.key}>
              <dt>{entry.key}</dt>
              <dd><IoValueView value={entry.value} depth={depth + 1} t={t} /></dd>
            </dl>
          )
        })}
        {omitted > 0 && (
          <p className="session-io-truncated">{truncatedLabel(omitted, t)}</p>
        )}
      </div>
    )
  }

  return (
    <div className="session-io-kv-wrap">
      <dl className="session-io-kv">
        {visibleEntries.map(entry => (
          <div className="session-io-kv-row" key={entry.key}>
            <dt>{entry.key}</dt>
            <dd><IoValueView value={entry.value} depth={depth + 1} t={t} /></dd>
          </div>
        ))}
      </dl>
      {omitted > 0 && (
        <p className="session-io-truncated">{truncatedLabel(omitted, t)}</p>
      )}
    </div>
  )
}

function IoDetailsFooter({
  summary,
  metadata,
  rawText,
  t,
}: {
  summary: string
  metadata?: IoEntry[]
  rawText: string
  t?: TFunction
}) {
  const metadataTitle = t ? t('sessionIo.metadataTitle') : '元数据'
  const rawJsonLabel = t ? t('sessionIo.rawJson') : '原始 JSON'
  return (
    <details className="session-io-details">
      <summary>{summary}</summary>
      {metadata && metadata.length > 0 && (
        <div className="session-io-metadata">
          <span className="session-io-section-key">{metadataTitle}</span>
          <IoEntriesView entries={metadata} depth={1} t={t} />
        </div>
      )}
      <div className="session-io-raw">
        <span className="session-io-section-key">{rawJsonLabel}</span>
        <pre className="session-io-raw-pre">{rawText}</pre>
      </div>
    </details>
  )
}

export function SessionIoMessage({
  payload,
  compact = false,
  t,
}: {
  payload: Record<string, unknown>
  compact?: boolean
  t?: TFunction
}) {
  const presented = presentIoMessage(payload)
  if (!presented) return null

  const rawJsonLabel = t ? t('sessionIo.rawJson') : '原始 JSON'
  const rootClass = `session-io-message${compact ? ' is-compact' : ''}`
  const { body } = presented

  if (body.kind === 'object' && body.primaryText !== undefined) {
    const metadataSummary = body.metadata.length > 0
      ? `${presented.format} · ${t ? t('sessionIo.metadataCount', { count: body.metadata.length }) : `${body.metadata.length} 项元数据`}`
      : `${presented.format} · ${rawJsonLabel}`
    return (
      <section className={`${rootClass} has-primary`} aria-label={presented.format}>
        {body.title && <strong className="session-io-title">{body.title}</strong>}
        <div className="session-io-prose">
          <MessageMarkdown text={body.primaryText} />
        </div>
        {body.fields.length > 0 && (
          <div className="session-io-context">
            <IoEntriesView entries={body.fields} depth={0} t={t} />
          </div>
        )}
        <IoDetailsFooter
          summary={metadataSummary}
          metadata={body.metadata}
          rawText={presented.rawText}
          t={t}
        />
      </section>
    )
  }

  if (body.kind === 'object') {
    const singleProse = compact && !body.title && body.metadata.length === 0
      ? extractSingleCompactProse(body.fields)
      : null
    if (singleProse !== null) {
      return (
        <section className={`${rootClass} is-single-prose`} aria-label={presented.format}>
          <p className="session-io-single-prose">{singleProse}</p>
          <IoDetailsFooter summary={presented.format} rawText={presented.rawText} t={t} />
        </section>
      )
    }
    const footerSummary = body.metadata.length > 0
      ? `${t ? t('sessionIo.metadataCount', { count: body.metadata.length }) : `${body.metadata.length} 项元数据`} · ${rawJsonLabel}`
      : rawJsonLabel
    return (
      <section className={rootClass} aria-label={presented.format}>
        <header className="session-io-header">
          <code className="session-io-badge">{presented.format}</code>
          {body.title && <strong className="session-io-title">{body.title}</strong>}
        </header>
        {body.fields.length > 0 ? (
          <IoEntriesView entries={body.fields} depth={0} t={t} />
        ) : (
          <code className="session-io-empty">{t ? t('sessionIo.emptyObject') : '{}'}</code>
        )}
        <IoDetailsFooter
          summary={footerSummary}
          metadata={body.metadata}
          rawText={presented.rawText}
          t={t}
        />
      </section>
    )
  }

  if (body.kind === 'text') {
    return (
      <section className={rootClass} aria-label={presented.format}>
        <header className="session-io-header">
          <code className="session-io-badge">{presented.format} · utf8</code>
        </header>
        <div className="session-io-prose">
          <MessageMarkdown text={body.text} />
        </div>
      </section>
    )
  }

  if (body.kind === 'resource') {
    return (
      <section className={rootClass} aria-label={presented.format}>
        <header className="session-io-header">
          <code className="session-io-badge">{presented.format} · resource</code>
        </header>
        <IoEntriesView entries={body.entries} depth={0} t={t} />
        <IoDetailsFooter summary={rawJsonLabel} rawText={presented.rawText} t={t} />
      </section>
    )
  }

  if (body.kind === 'value') {
    return (
      <section className={rootClass} aria-label={presented.format}>
        <header className="session-io-header">
          <code className="session-io-badge">{presented.format}</code>
        </header>
        <IoValueView value={body.value} depth={0} t={t} />
        <IoDetailsFooter summary={rawJsonLabel} rawText={presented.rawText} t={t} />
      </section>
    )
  }

  return (
    <section className={rootClass} aria-label={presented.format}>
      <header className="session-io-header">
        <code className="session-io-badge">{presented.format} · {presented.encoding}</code>
      </header>
      <p className="session-io-diagnostic">{body.message}</p>
    </section>
  )
}
