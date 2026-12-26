// Persisted domain numbers are lexemes, not JavaScript floating-point values.
type Data = { type: string; value?: unknown }

const NUMBER_LEXEME_RE = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?$/
const PRIMARY_TEXT_KEYS = ['text', 'body', 'message', 'markdown', 'content', 'prompt'] as const
const TITLE_KEYS = ['title', 'subject', 'name'] as const
const METADATA_KEY_RE =
  /(?:^|_)(?:id|ids|uuid|uid|ref|hash|sha256|digest|version|revision|epoch|timestamp|created_at|updated_at|actant_id|principal_id|session_id|context_id|workspace_id|thread_id|input_id|delivery_id|request_id|account_id)$|(?:Id|Ids|Ref|Hash|At|Version|Revision|Epoch)$/

export interface IoEntry {
  key: string
  value: IoValue
}

export type IoValue =
  | { kind: 'null' }
  | { kind: 'boolean'; value: boolean }
  | { kind: 'number'; lexeme: string }
  | { kind: 'string'; value: string }
  | { kind: 'array'; items: IoValue[] }
  | { kind: 'object'; entries: IoEntry[] }

export type PresentedIoBody =
  | {
      kind: 'object'
      title?: string
      primaryText?: string
      primaryKey?: string
      fields: IoEntry[]
      metadata: IoEntry[]
    }
  | { kind: 'value'; value: IoValue }
  | { kind: 'text'; text: string }
  | { kind: 'resource'; entries: IoEntry[] }
  | { kind: 'diagnostic'; message: string }

export interface PresentedIoMessage {
  format: string
  formatId: string
  formatVersion: string
  encoding: string
  chat: boolean
  rawText: string
  body: PresentedIoBody
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

export function formatIoData(value: unknown, depth = 0): string {
  if (depth > 40) throw new Error('IO data nesting limit exceeded')
  const data = record(value) as Data | null
  if (!data) throw new Error('Invalid persisted IO data')
  switch (data.type) {
    case 'null': return 'null'
    case 'boolean': if (typeof data.value === 'boolean') return String(data.value); break
    case 'number': if (typeof data.value === 'string' && NUMBER_LEXEME_RE.test(data.value)) return data.value; break
    case 'string': if (typeof data.value === 'string') return JSON.stringify(data.value); break
    case 'array': if (Array.isArray(data.value)) return `[${data.value.map(item => formatIoData(item, depth + 1)).join(', ')}]`; break
    case 'object': {
      const object = record(data.value)
      if (object) {
        const pad = '  '.repeat(depth + 1)
        const entries = Object.entries(object).map(([key, entry]) => `${pad}${JSON.stringify(key)}: ${formatIoData(entry, depth + 1)}`)
        return entries.length ? `{\n${entries.join(',\n')}\n${'  '.repeat(depth)}}` : '{}'
      }
      break
    }
  }
  throw new Error('Invalid persisted IO data')
}

function decodeIoValue(value: unknown, depth = 0): IoValue {
  if (depth > 40) throw new Error('IO data nesting limit exceeded')
  const data = record(value) as Data | null
  if (!data) throw new Error('Invalid persisted IO data')
  switch (data.type) {
    case 'null': return { kind: 'null' }
    case 'boolean':
      if (typeof data.value === 'boolean') return { kind: 'boolean', value: data.value }
      break
    case 'number':
      if (typeof data.value === 'string' && NUMBER_LEXEME_RE.test(data.value)) {
        return { kind: 'number', lexeme: data.value }
      }
      break
    case 'string':
      if (typeof data.value === 'string') return { kind: 'string', value: data.value }
      break
    case 'array':
      if (Array.isArray(data.value)) {
        return { kind: 'array', items: data.value.map(item => decodeIoValue(item, depth + 1)) }
      }
      break
    case 'object': {
      const object = record(data.value)
      if (object) {
        return {
          kind: 'object',
          entries: Object.entries(object).map(([key, entry]) => ({
            key,
            value: decodeIoValue(entry, depth + 1),
          })),
        }
      }
      break
    }
  }
  throw new Error('Invalid persisted IO data')
}

function fromPlainValue(value: unknown, depth = 0): IoValue {
  if (depth > 20) return { kind: 'string', value: '[nesting limit exceeded]' }
  if (value === null || value === undefined) return { kind: 'null' }
  if (typeof value === 'boolean') return { kind: 'boolean', value }
  if (typeof value === 'number') {
    return Number.isFinite(value)
      ? { kind: 'number', lexeme: String(value) }
      : { kind: 'string', value: String(value) }
  }
  if (typeof value === 'string') return { kind: 'string', value }
  if (Array.isArray(value)) {
    return { kind: 'array', items: value.map(item => fromPlainValue(item, depth + 1)) }
  }
  const object = record(value)
  if (object) {
    const entries: IoEntry[] = []
    for (const [key, entry] of Object.entries(object)) {
      if (entry === undefined) continue
      entries.push({ key, value: fromPlainValue(entry, depth + 1) })
    }
    return { kind: 'object', entries }
  }
  return { kind: 'string', value: String(value) }
}

function isShortSingleLineScalar(value: IoValue): boolean {
  switch (value.kind) {
    case 'null':
    case 'boolean':
      return true
    case 'number':
      return value.lexeme.length <= 160
    case 'string':
      return value.value.length <= 160 && !value.value.includes('\n') && !value.value.includes('\r')
    case 'array':
    case 'object':
      return false
  }
}

function isMetadataEntry(entry: IoEntry): boolean {
  return isShortSingleLineScalar(entry.value) && METADATA_KEY_RE.test(entry.key)
}

function decomposeObjectEntries(entries: IoEntry[]): Extract<PresentedIoBody, { kind: 'object' }> {
  let primaryKey: string | undefined
  let primaryText: string | undefined
  for (const candidate of PRIMARY_TEXT_KEYS) {
    const match = entries.find(entry => entry.key === candidate && entry.value.kind === 'string' && entry.value.value.trim().length > 0)
    if (match && match.value.kind === 'string') {
      primaryKey = match.key
      primaryText = match.value.value
      break
    }
  }

  let titleKey: string | undefined
  let title: string | undefined
  for (const candidate of TITLE_KEYS) {
    if (candidate === primaryKey) continue
    const match = entries.find(entry =>
      entry.key === candidate
      && entry.value.kind === 'string'
      && entry.value.value.trim().length > 0
      && entry.value.value.length <= 160
      && !entry.value.value.includes('\n')
      && !entry.value.value.includes('\r'),
    )
    if (match && match.value.kind === 'string') {
      titleKey = match.key
      title = match.value.value.trim()
      break
    }
  }

  const fields: IoEntry[] = []
  const metadata: IoEntry[] = []
  for (const entry of entries) {
    if (entry.key === primaryKey || entry.key === titleKey) continue
    if (isMetadataEntry(entry)) metadata.push(entry)
    else fields.push(entry)
  }

  if (!primaryText && !title && fields.length === 0 && metadata.length > 0) {
    return { kind: 'object', fields: metadata, metadata: [] }
  }

  return {
    kind: 'object',
    ...(title !== undefined ? { title } : {}),
    ...(primaryText !== undefined ? { primaryText, primaryKey } : {}),
    fields,
    metadata,
  }
}

function ioMessageFromPayload(payload: Record<string, unknown>): Record<string, unknown> | null {
  const input = record(payload.session_io)
  const request = record(input?.request)
  return record(request?.message ?? payload.io_message)
}

function resourceMetadataObject(payload: Record<string, unknown>, resourceId: string): Record<string, unknown> {
  const input = record(payload.session_io)
  const binding = record(input?.binding)
  const resources = Array.isArray(binding?.resources)
    ? binding.resources
    : Array.isArray(payload.io_resources)
      ? payload.io_resources
      : []
  const metadata = resources
    .map(record)
    .find(item => item?.original_resource_id === resourceId || item?.resource_id === resourceId)
  return { resource_id: resourceId, ...(metadata ?? {}) }
}

// Used solely for lane routing in presentation.ts so per-step annotation
// outputs stay in the execution_output lane instead of flooding Dialogue.
export function isResponseAnnotationsPayload(payload: Record<string, unknown>): boolean {
  const message = ioMessageFromPayload(payload)
  const format = record(message?.format)
  return format?.id === 'morphz.response.annotations'
}

export function presentIoMessage(payload: Record<string, unknown>): PresentedIoMessage | null {
  const message = ioMessageFromPayload(payload)
  if (!message) return null
  const format = record(message.format)
  const content = record(message.content)
  if (!format || !content) {
    const diagnostic = 'The persisted message cannot be decoded.'
    return {
      format: 'Invalid message',
      formatId: '',
      formatVersion: '',
      encoding: 'unknown',
      chat: false,
      rawText: diagnostic,
      body: { kind: 'diagnostic', message: diagnostic },
    }
  }
  const formatId = String(format.id)
  const formatVersion = String(format.version)
  const label = `${formatId}@${formatVersion}`
  const chat = format.id === 'morphz.chat' && format.version === '1'
  const encoding = String(content.encoding)

  if (content.encoding === 'utf8' && typeof content.value === 'string') {
    return {
      format: label,
      formatId,
      formatVersion,
      encoding: 'utf8',
      chat,
      rawText: content.value,
      body: { kind: 'text', text: content.value },
    }
  }

  if (content.encoding === 'resource' && typeof content.resource_id === 'string') {
    const resource = resourceMetadataObject(payload, content.resource_id)
    const entries: IoEntry[] = []
    for (const [key, entry] of Object.entries(resource)) {
      if (entry === undefined) continue
      entries.push({ key, value: fromPlainValue(entry) })
    }
    return {
      format: label,
      formatId,
      formatVersion,
      encoding: 'resource',
      chat: false,
      rawText: JSON.stringify(resource, null, 2),
      body: { kind: 'resource', entries },
    }
  }

  if (content.encoding === 'json') {
    try {
      const value = decodeIoValue(content.value)
      const rawText = formatIoData(content.value)
      const body: PresentedIoBody = value.kind === 'object'
        ? decomposeObjectEntries(value.entries)
        : { kind: 'value', value }
      return {
        format: label,
        formatId,
        formatVersion,
        encoding: 'json',
        chat,
        rawText,
        body,
      }
    } catch {
      const diagnostic = 'The persisted message cannot be decoded.'
      return {
        format: label,
        formatId,
        formatVersion,
        encoding: 'json',
        chat: false,
        rawText: diagnostic,
        body: { kind: 'diagnostic', message: diagnostic },
      }
    }
  }

  const diagnostic = 'This representation is not supported by this inspector.'
  return {
    format: label,
    formatId,
    formatVersion,
    encoding,
    chat: false,
    rawText: diagnostic,
    body: { kind: 'diagnostic', message: diagnostic },
  }
}

export function inspectIoMessage(payload: Record<string, unknown>): { format: string; encoding: string; text: string; chat: boolean } | null {
  const message = ioMessageFromPayload(payload)
  if (!message) return null
  const format = record(message.format)
  const content = record(message.content)
  if (!format || !content) return { format: 'Invalid message', encoding: 'unknown', text: 'The persisted message cannot be decoded.', chat: false }
  const label = `${String(format.id)}@${String(format.version)}`
  const chat = format.id === 'morphz.chat' && format.version === '1'
  if (content.encoding === 'utf8' && typeof content.value === 'string') return { format: label, encoding: 'utf8', text: content.value, chat }
  if (content.encoding === 'resource' && typeof content.resource_id === 'string') {
    const resource = resourceMetadataObject(payload, content.resource_id)
    return { format: label, encoding: 'resource', text: JSON.stringify(resource, null, 2), chat: false }
  }
  try {
    if (content.encoding === 'json') {
      if (chat) {
        const data = record(content.value)
        const text = record(record(data?.value)?.text)
        if (text?.type === 'string' && typeof text.value === 'string') return { format: label, encoding: 'json', text: text.value, chat: true }
      }
      return { format: label, encoding: 'json', text: formatIoData(content.value), chat: false }
    }
  } catch { return { format: label, encoding: 'json', text: 'The persisted message cannot be decoded.', chat: false } }
  return { format: label, encoding: String(content.encoding), text: 'This representation is not supported by this inspector.', chat: false }
}
