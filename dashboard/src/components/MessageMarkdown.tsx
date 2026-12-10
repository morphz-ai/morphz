import { isValidElement, memo, useMemo, useRef, useState, type ReactNode } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import remarkBreaks from 'remark-breaks'
import { Check, ChevronDown, ChevronUp, Copy } from 'lucide-react'
import { copyTextToClipboard } from '../utils/clipboard'

const LANG_NAMES: Record<string, string> = {
  html: 'HTML',
  htm: 'HTML',
  xml: 'XML',
  svg: 'SVG',
  css: 'CSS',
  js: 'JavaScript',
  javascript: 'JavaScript',
  ts: 'TypeScript',
  typescript: 'TypeScript',
  tsx: 'TSX',
  jsx: 'JSX',
  json: 'JSON',
  yaml: 'YAML',
  yml: 'YAML',
  md: 'Markdown',
  markdown: 'Markdown',
  py: 'Python',
  python: 'Python',
  rs: 'Rust',
  rust: 'Rust',
  go: 'Go',
  sh: 'Shell',
  bash: 'Bash',
  sql: 'SQL',
  text: '文本',
  txt: '文本',
}

function codeLanguage(children: ReactNode): string {
  if (isValidElement<{ className?: unknown }>(children)) {
    const cls = typeof children.props.className === 'string' ? children.props.className : ''
    const match = /language-([^\s]+)/i.exec(cls)
    if (match?.[1]) {
      const lower = match[1].toLowerCase()
      return LANG_NAMES[lower] ?? (lower.length <= 4 ? lower.toUpperCase() : match[1])
    }
  }
  return '代码'
}

function extractText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(extractText).join('')
  if (isValidElement<{ children?: ReactNode }>(node)) return extractText(node.props.children)
  return ''
}

function MarkdownCodeBlock({ children }: { children?: ReactNode }) {
  const preRef = useRef<HTMLPreElement>(null)
  const [copied, setCopied] = useState(false)
  const [collapsed, setCollapsed] = useState(false)
  const timerRef = useRef<number | undefined>(undefined)

  const language = useMemo(() => codeLanguage(children), [children])
  const lineCount = useMemo(() => {
    const text = extractText(children).replace(/\n$/, '')
    return text ? text.split('\n').length : 0
  }, [children])
  const collapsible = lineCount >= 24

  const handleCopy = async () => {
    const text = preRef.current?.textContent ?? ''
    if (!text) return
    try {
      await copyTextToClipboard(text)
      setCopied(true)
      window.clearTimeout(timerRef.current)
      timerRef.current = window.setTimeout(() => setCopied(false), 2000)
    } catch {
      setCopied(false)
    }
  }

  return (
    <div className="md-code-block" data-collapsed={collapsible && collapsed ? 'true' : undefined}>
      <div className="md-code-header">
        <div className="md-code-meta">
          <span className="md-code-lang">{language}</span>
          {lineCount >= 10 && <span className="md-code-lines">{lineCount} 行</span>}
        </div>
        <div className="md-code-actions">
          {collapsible && (
            <button
              type="button"
              className="md-code-btn"
              aria-expanded={!collapsed}
              onClick={() => setCollapsed(prev => !prev)}
            >
              {collapsed ? <ChevronDown size={13} /> : <ChevronUp size={13} />}
              <span>{collapsed ? '展开' : '收起'}</span>
            </button>
          )}
          <button
            type="button"
            className="md-code-btn md-code-copy"
            data-copied={copied ? 'true' : undefined}
            onClick={() => void handleCopy()}
          >
            {copied ? <Check size={13} /> : <Copy size={13} />}
            <span>{copied ? '已复制' : '复制'}</span>
          </button>
        </div>
      </div>
      <pre ref={preRef}>{children}</pre>
    </div>
  )
}

// Main conversation and passage discussions use the same renderer. Keeping
// this pure also prevents historical messages from re-parsing on each delta.
export const MessageMarkdown = memo(function MessageMarkdown({ text }: { text: string }) {
  return <ReactMarkdown
    remarkPlugins={[remarkGfm, remarkBreaks]}
    components={{
      a: ({ href, children }) => <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>,
      pre: ({ children }) => <MarkdownCodeBlock>{children}</MarkdownCodeBlock>,
    }}
  >{text}</ReactMarkdown>
})
