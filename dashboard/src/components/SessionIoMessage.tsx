import type { TFunction } from 'i18next'
import { inspectIoMessage, parseResponseAnnotationsMessage } from '../app/sessionIo'

export function SessionIoMessage({
  payload,
  t,
}: {
  payload: Record<string, unknown>
  t?: TFunction
}) {
  const annotation = parseResponseAnnotationsMessage(payload)
  if (annotation) {
    const badge = t ? t('annotations.badge') : '执行说明'
    const resultLabel = t ? t('annotations.resultLabel') : '结果'
    const rawJsonLabel = t ? t('annotations.rawJson') : '原始 JSON'
    return (
      <section className="response-annotation-card" aria-label={badge}>
        <header className="response-annotation-header">
          <span className="response-annotation-badge">{badge}</span>
          {annotation.title && (
            <strong className="response-annotation-title">{annotation.title}</strong>
          )}
        </header>
        {annotation.progress && (
          <p className="response-annotation-progress">{annotation.progress}</p>
        )}
        {annotation.result && (
          <p className="response-annotation-result">
            <span>{resultLabel}</span>
            <strong>{annotation.result}</strong>
          </p>
        )}
        {annotation.calls.length > 0 && (
          <ul className="response-annotation-calls">
            {annotation.calls.map(call => (
              <li key={`${call.index}-${call.intent}`}>
                <code>{t ? t('annotations.stepLabel', { index: call.index + 1 }) : `#${call.index + 1}`}</code>
                <span>{call.intent}</span>
              </li>
            ))}
          </ul>
        )}
        {annotation.observations.length > 0 && (
          <ul className="response-annotation-observations">
            {annotation.observations.map((obs, idx) => (
              <li key={`${obs.ref ?? idx}-${obs.result}`}>
                {obs.ref && <code>{obs.ref}</code>}
                <span>{obs.result}</span>
              </li>
            ))}
          </ul>
        )}
        <details className="response-annotation-raw">
          <summary>{rawJsonLabel}</summary>
          <pre>{annotation.rawJson}</pre>
        </details>
      </section>
    )
  }
  const message = inspectIoMessage(payload)
  if (!message) return null
  return <section className="session-io-message" aria-label={message.format}>
    <small>{message.format} · {message.encoding}</small>
    <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: '28rem', overflow: 'auto' }}>{message.text}</pre>
  </section>
}
