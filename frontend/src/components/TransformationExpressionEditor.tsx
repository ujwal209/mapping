import { useRef } from 'react'

const tokens = /("(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?|\b\d+(?:\.\d+)?\b|[A-Za-z_]\w*|[()[\],])/g

function highlight(expression: string) {
  return expression.split(tokens).map((part, index) => {
    if (index % 2 === 0) return part
    const color = /^['"]/.test(part) ? 'text-emerald-300'
      : /^\d/.test(part) ? 'text-amber-300'
      : part === 'value' || part === 'source' ? 'text-cyan-300'
      : /^[A-Za-z_]/.test(part) ? 'text-violet-300'
      : 'text-slate-400'
    return <span key={index} className={color}>{part}</span>
  })
}

export function TransformationExpressionEditor({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const backdrop = useRef<HTMLDivElement>(null)
  const gutter = useRef<HTMLDivElement>(null)
  const lines = value.split('\n')
  const metrics = 'whitespace-pre px-3 py-3 text-sm leading-6 [tab-size:2] font-normal tracking-normal'

  return (
    <div className="grid grid-cols-[2.5rem_minmax(0,1fr)] bg-slate-950 text-slate-100">
      <div ref={gutter} aria-hidden="true" className="h-44 overflow-hidden border-r border-slate-800 py-3 text-right text-xs tabular-nums leading-6 text-slate-400">
        {lines.map((_, index) => <div key={index} className="pr-2">{index + 1}</div>)}
      </div>
      <div className="relative h-44 min-w-0">
        <div ref={backdrop} aria-hidden="true" className="pointer-events-none absolute inset-0 overflow-hidden forced-colors:hidden">
          <pre className={`${metrics} min-h-full min-w-max font-[inherit]`}>{value ? highlight(value) : <span className="text-slate-400">upper(trim(value))</span>}{'\n'}</pre>
        </div>
        <textarea id="transformation-expression" required maxLength={2048} wrap="off" spellCheck={false}
          autoCapitalize="off" autoCorrect="off" value={value} onChange={event => onChange(event.target.value)}
          onScroll={event => {
            const { scrollTop, scrollLeft } = event.currentTarget
            if (backdrop.current) { backdrop.current.scrollTop = scrollTop; backdrop.current.scrollLeft = scrollLeft }
            if (gutter.current) gutter.current.scrollTop = scrollTop
          }}
          className={`${metrics} absolute inset-0 h-full w-full resize-none bg-transparent text-transparent caret-white outline-none selection:bg-blue-500/40 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-400 forced-colors:text-[CanvasText] forced-colors:caret-auto forced-colors:focus-visible:outline`} />
      </div>
    </div>
  )
}
