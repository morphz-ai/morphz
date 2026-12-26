// Persisted domain numbers are lexemes, not JavaScript floating-point values.
type Data = { type: string; value?: unknown }
function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null
}
export function formatIoData(value: unknown, depth = 0): string {
  if (depth > 40) throw new Error('IO data nesting limit exceeded')
  const data = record(value) as Data | null
  if (!data) throw new Error('Invalid persisted IO data')
  switch (data.type) {
    case 'null': return 'null'
    case 'boolean': if (typeof data.value === 'boolean') return String(data.value); break
    case 'number': if (typeof data.value === 'string' && /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?$/.test(data.value)) return data.value; break
    case 'string': if (typeof data.value === 'string') return JSON.stringify(data.value); break
    case 'array': if (Array.isArray(data.value)) return `[${data.value.map(value => formatIoData(value, depth + 1)).join(', ')}]`; break
    case 'object': {
      const object = record(data.value)
      if (object) {
        const pad = '  '.repeat(depth + 1)
        const entries = Object.entries(object).map(([key, value]) => `${pad}${JSON.stringify(key)}: ${formatIoData(value, depth + 1)}`)
        return entries.length ? `{\n${entries.join(',\n')}\n${'  '.repeat(depth)}}` : '{}'
      }
      break
    }
  }
  throw new Error('Invalid persisted IO data')
}
export interface ResponseAnnotationCall {
  index: number
  intent: string
}

export interface ResponseAnnotationObservation {
  ref?: string
  result: string
}

export interface ResponseAnnotationsMessage {
  version: string
  title?: string
  progress?: string
  result?: string
  calls: ResponseAnnotationCall[]
  observations: ResponseAnnotationObservation[]
  rawJson: string
}

function decodeIoData(value: unknown, depth = 0): unknown {
  if (depth > 40) throw new Error('IO data nesting limit exceeded')
  const data = record(value) as Data | null
  if (!data) throw new Error('Invalid persisted IO data')
  switch (data.type) {
    case 'null': return null
    case 'boolean': if (typeof data.value === 'boolean') return data.value; break
    case 'number':
      if (typeof data.value === 'string' && /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?$/.test(data.value)) {
        return data.value
      }
      break
    case 'string': if (typeof data.value === 'string') return data.value; break
    case 'array': if (Array.isArray(data.value)) return data.value.map(item => decodeIoData(item, depth + 1)); break
    case 'object': {
      const object = record(data.value)
      if (object) {
        const result: Record<string, unknown> = {}
        for (const [key, entry] of Object.entries(object)) result[key] = decodeIoData(entry, depth + 1)
        return result
      }
      break
    }
  }
  throw new Error('Invalid persisted IO data')
}

function nonEmptyText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed ? trimmed : undefined
}

function parseNonNegativeInt(value: unknown): number | null {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0) return value
  if (typeof value === 'string' && /^(?:0|[1-9][0-9]*)$/.test(value)) {
    const parsed = Number(value)
    if (Number.isSafeInteger(parsed) && parsed >= 0) return parsed
  }
  return null
}

function ioMessageFromPayload(payload: Record<string, unknown>): Record<string, unknown> | null {
  const input = record(payload.session_io)
  const request = record(input?.request)
  return record(request?.message ?? payload.io_message)
}

export function isResponseAnnotationsPayload(payload: Record<string, unknown>): boolean {
  const message = ioMessageFromPayload(payload)
  const format = record(message?.format)
  return format?.id === 'morphz.response.annotations'
}

export function parseResponseAnnotationsMessage(
  payload: Record<string, unknown>,
): ResponseAnnotationsMessage | null {
  const message = ioMessageFromPayload(payload)
  const format = record(message?.format)
  const content = record(message?.content)
  if (!format || !content || format.id !== 'morphz.response.annotations' || content.encoding !== 'json') {
    return null
  }
  try {
    const decoded = record(decodeIoData(content.value))
    if (!decoded) return null
    const execution = record(decoded.execution)
    const title = nonEmptyText(execution?.title)
    const progress = nonEmptyText(execution?.progress)
    const result = nonEmptyText(execution?.result)
    const calls: ResponseAnnotationCall[] = []
    if (Array.isArray(decoded.calls)) {
      for (const rawCall of decoded.calls) {
        const call = record(rawCall)
        const intent = nonEmptyText(call?.intent)
        const index = parseNonNegativeInt(call?.index)
        if (intent && index !== null) calls.push({ index, intent })
      }
    }
    const observations: ResponseAnnotationObservation[] = []
    if (Array.isArray(decoded.observations)) {
      for (const rawObservation of decoded.observations) {
        const obs = record(rawObservation)
        const text = nonEmptyText(obs?.result) ?? nonEmptyText(obs?.summary)
        if (!text) continue
        const ref = nonEmptyText(obs?.ref)
        observations.push(ref ? { ref, result: text } : { result: text })
      }
    }
    if (!title && !progress && !result && calls.length === 0 && observations.length === 0) {
      return null
    }
    return {
      version: String(format.version ?? '1'),
      ...(title ? { title } : {}),
      ...(progress ? { progress } : {}),
      ...(result ? { result } : {}),
      calls,
      observations,
      rawJson: formatIoData(content.value),
    }
  } catch {
    return null
  }
}

export function inspectIoMessage(payload: Record<string, unknown>): { format: string; encoding: string; text: string; chat: boolean } | null {
  const input = record(payload.session_io)
  const message = ioMessageFromPayload(payload)
  if (!message) return null
  const format = record(message.format)
  const content = record(message.content)
  if (!format || !content) return { format: 'Invalid message', encoding: 'unknown', text: 'The persisted message cannot be decoded.', chat: false }
  const label = `${String(format.id)}@${String(format.version)}`
  const chat = format.id === 'morphz.chat' && format.version === '1'
  if (content.encoding === 'utf8' && typeof content.value === 'string') return {format: label, encoding: 'utf8', text: content.value, chat}
  if (content.encoding === 'resource' && typeof content.resource_id === 'string') {
    const binding = record(input?.binding)
    const resources = Array.isArray(binding?.resources) ? binding.resources : Array.isArray(payload.io_resources) ? payload.io_resources : []
    const metadata = resources.map(record).find(item => item?.original_resource_id === content.resource_id || item?.resource_id === content.resource_id)
    return { format: label, encoding: 'resource', text: JSON.stringify({resource_id:content.resource_id,...(metadata ?? {})},null,2), chat: false }
  }
  try {
    if (content.encoding === 'json') {
      if (chat) {
        const data = record(content.value)
        const text = record(record(data?.value)?.text)
        if (text?.type === 'string' && typeof text.value === 'string') return {format: label, encoding: 'json', text: text.value, chat: true}
      }
      return {format: label, encoding: 'json', text: formatIoData(content.value), chat: false}
    }
  } catch { return {format: label, encoding: 'json', text: 'The persisted message cannot be decoded.', chat: false} }
  return {format: label, encoding: String(content.encoding), text: 'This representation is not supported by this inspector.', chat: false}
}
