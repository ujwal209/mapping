import { useEffect, useId, useMemo, useRef, useState, type PointerEvent } from 'react'
import { ArrowLeft, ArrowRight, Database, GitBranch, Maximize, Minus, Plus, RotateCcw, Search, X } from 'lucide-react'
import { WorkspaceLoading } from '@/components/WorkspaceLoading'
import { systemsApi, type SchemaCoverage, type SchemaGraphResponse } from '@/lib/api/systemsApi'

const PAGE_SIZE = 30
const CARD_WIDTH = 216
const CARD_HEIGHT = 68
const COLUMN_STEP = 310
const ROW_STEP = 150
type Point = { x: number; y: number }
type Drag = { pointer: number; table?: string; start: Point; origin: Point; moved: boolean }
type Relationship = SchemaGraphResponse['relationships'][number]

const pair = (edge: Relationship) => JSON.stringify([edge.table, edge.referenced_table].sort())

function relationshipCurve(from: Point, to: Point, lane: number, self: boolean) {
  if (self) {
    const x = from.x + CARD_WIDTH
    const y = from.y + CARD_HEIGHT / 2
    const bend = 26 + Math.abs(lane)
    const end = { x: x + 2, y: y + 17 }
    return { start: { x, y: y - 16 }, end, path: `M ${x} ${y - 16} C ${x + bend} ${y - 37} ${x + bend} ${y + 39} ${end.x} ${end.y}` }
  }
  const dx = to.x - from.x
  const dy = to.y - from.y
  const port = Math.max(-25, Math.min(25, lane))
  if (Math.abs(dx) > COLUMN_STEP * 1.5 && Math.abs(dy) < CARD_HEIGHT / 2) {
    const start = { x: from.x + CARD_WIDTH / 2 + port, y: from.y }
    const end = { x: to.x + CARD_WIDTH / 2 + port, y: to.y - 3 }
    const top = Math.min(start.y, end.y) - 32 - Math.abs(port)
    const sign = dx > 0 ? 1 : -1
    return { start, end, path: `M ${start.x} ${start.y} V ${top + 14} Q ${start.x} ${top} ${start.x + 14 * sign} ${top} H ${end.x - 14 * sign} Q ${end.x} ${top} ${end.x} ${top + 14} V ${end.y}` }
  }
  if (Math.abs(dy) > ROW_STEP * 1.5 && Math.abs(dx) < CARD_WIDTH / 2) {
    const start = { x: from.x, y: from.y + CARD_HEIGHT / 2 + port }
    const end = { x: to.x - 3, y: to.y + CARD_HEIGHT / 2 + port }
    const left = Math.min(start.x, end.x) - 26 - Math.abs(port)
    const sign = dy > 0 ? 1 : -1
    return { start, end, path: `M ${start.x} ${start.y} H ${left + 14} Q ${left} ${start.y} ${left} ${start.y + 14 * sign} V ${end.y - 14 * sign} Q ${left} ${end.y} ${left + 14} ${end.y} H ${end.x}` }
  }
  const horizontal = Math.abs(dx) >= CARD_WIDTH + 24 || Math.abs(dy) < CARD_HEIGHT + 24
  const sign = (horizontal ? dx : dy) >= 0 ? 1 : -1
  const start = horizontal
    ? { x: from.x + (sign > 0 ? CARD_WIDTH : 0), y: from.y + CARD_HEIGHT / 2 + port }
    : { x: from.x + CARD_WIDTH / 2 + port, y: from.y + (sign > 0 ? CARD_HEIGHT : 0) }
  const end = horizontal
    ? { x: to.x + (sign > 0 ? -3 : CARD_WIDTH + 3), y: to.y + CARD_HEIGHT / 2 + port }
    : { x: to.x + CARD_WIDTH / 2 + port, y: to.y + (sign > 0 ? -3 : CARD_HEIGHT + 3) }
  const bend = Math.max(24, Math.abs(horizontal ? end.x - start.x : end.y - start.y) * .46) * sign
  const path = horizontal
    ? `M ${start.x} ${start.y} C ${start.x + bend} ${start.y} ${end.x - bend} ${end.y} ${end.x} ${end.y}`
    : `M ${start.x} ${start.y} C ${start.x} ${start.y + bend} ${end.x} ${end.y - bend} ${end.x} ${end.y}`
  return { start, end, path }
}

export const schemaCoverageNote: Partial<Record<SchemaCoverage, string>> = {
  openapi: 'Supabase REST shows the keys exposed in OpenAPI. Use a PostgreSQL connection for composite relationships, constraint definitions, and full catalog coverage.',
  sqlite: 'SQLite exposes keys and relationships through its catalog. Use the table definition to review CHECK clauses and other declaration details.',
  unavailable: 'This connector does not expose a relational constraint catalog.',
}

export function ConnectorSchemaGraph({ systemId, revision, openTable }: {
  systemId: string
  revision: number
  openTable: (table: string) => void
}) {
  const [graph, setGraph] = useState<SchemaGraphResponse | null>(null)
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)
  const [query, setQuery] = useState('')
  const [focus, setFocus] = useState('')
  const [selected, setSelected] = useState('')
  const [selectedEdge, setSelectedEdge] = useState<Relationship | null>(null)
  const [page, setPage] = useState(0)
  const [columnCount, setColumnCount] = useState(3)
  const [movedTables, setMovedTables] = useState(new Map<string, Point>())
  const [view, setView] = useState({ x: 0, y: 0, zoom: 1 })
  const section = useRef<HTMLElement>(null)
  const canvas = useRef<HTMLDivElement>(null)
  const drag = useRef<Drag | null>(null)
  const suppressClick = useRef(false)
  const arrowId = useId()

  useEffect(() => {
    const request = new AbortController()
    setGraph(null)
    setError('')
    systemsApi.getSchemaGraph(systemId, request.signal).then(
      result => { if (!request.signal.aborted) setGraph(result) },
      failure => {
        if (!request.signal.aborted) {
          setError(failure instanceof Error ? failure.message : 'Could not load the database schema.')
        }
      },
    )
    setSelectedEdge(null)
    return () => request.abort()
  }, [systemId, revision, retry])

  useEffect(() => {
    if (!section.current) return
    const resize = new ResizeObserver(([entry]) => {
      const available = entry.contentRect.width
      if (available === 0) return
      setColumnCount(Math.max(1, Math.min(3, 1 + Math.floor((available - CARD_WIDTH - 56) / COLUMN_STEP))))
    })
    resize.observe(section.current)
    return () => resize.disconnect()
  }, [graph])

  const inspect = selected || focus
  const layout = useMemo(() => {
    if (!graph) return null
    const catalog = new Map(graph.tables.map(table => [table.name, table.column_count]))
    const byTable = new Map<string, Relationship[]>()
    for (const edge of graph.relationships) {
      for (const name of new Set([edge.table, edge.referenced_table])) {
        const links = byTable.get(name) ?? []
        links.push(edge)
        byTable.set(name, links)
      }
    }
    const related = byTable.get(inspect) ?? []
    const focusedEdges = byTable.get(focus) ?? []
    const matches: string[] = []
    if (focus) {
      matches.push(...new Set([focus, ...focusedEdges.flatMap(edge => [edge.table, edge.referenced_table])]))
    } else {
      // Keep neighbouring tables together before splitting a large schema across pages.
      const remaining = new Set([...catalog.keys()].filter(name => name.toLowerCase().includes(query.trim().toLowerCase())))
      for (const first of remaining) {
        const group = [first]
        remaining.delete(first)
        for (const table of group) {
          for (const edge of byTable.get(table) ?? []) {
            const neighbour = edge.table === table ? edge.referenced_table : edge.table
            if (remaining.delete(neighbour)) group.push(neighbour)
          }
        }
        matches.push(...group)
      }
    }
    const pageCount = Math.max(1, Math.ceil(matches.length / PAGE_SIZE))
    const currentPage = Math.min(page, pageCount - 1)
    const names = matches.slice(currentPage * PAGE_SIZE, (currentPage + 1) * PAGE_SIZE)
    if (focus && currentPage > 0) names.unshift(focus)
    const visible = new Set(names)
    const edges = (focus ? focusedEdges : graph.relationships).filter(edge => visible.has(edge.table) && visible.has(edge.referenced_table))
    const parallel = new Map<string, Relationship[]>()
    for (const edge of edges) {
      const key = pair(edge)
      const links = parallel.get(key) ?? []
      links.push(edge)
      parallel.set(key, links)
    }
    return { catalog, related, names, edges, parallel, pageCount, currentPage }
  }, [graph, inspect, focus, query, page])

  if (error) {
    return <div className="m-4 space-y-3 p-4 text-sm" role="alert">
      <p>{error}</p>
      <button type="button" className="studio-utility" onClick={() => setRetry(value => value + 1)}>Try again</button>
    </div>
  }
  if (!graph || !layout) return <WorkspaceLoading label="Loading schema graph…" embedded />

  const { catalog, related, names, edges, parallel, pageCount, currentPage } = layout
  const positions = new Map(names.map((name, index) => [name, movedTables.get(name) ?? {
    x: 48 + (index % columnCount) * COLUMN_STEP,
    y: 60 + Math.floor(index / columnCount) * ROW_STEP,
  }]))
  const select = (name: string) => { setFocus(name); setSelected(name); setSelectedEdge(null); setPage(0); setView({ x: 0, y: 0, zoom: 1 }) }

  function beginDrag(event: PointerEvent<HTMLElement>, table?: string, origin: Point = view) {
    if (event.button !== 0 || drag.current) return
    event.stopPropagation()
    suppressClick.current = false
    event.currentTarget.setPointerCapture(event.pointerId)
    drag.current = { pointer: event.pointerId, table, origin, start: { x: event.clientX, y: event.clientY }, moved: false }
  }

  function moveDrag(event: PointerEvent<HTMLElement>) {
    const active = drag.current
    if (!active || active.pointer !== event.pointerId) return
    const dx = event.clientX - active.start.x
    const dy = event.clientY - active.start.y
    if (!active.moved && Math.hypot(dx, dy) < 4) return
    active.moved = true
    if (active.table) {
      const name = active.table
      setMovedTables(current => new Map(current).set(name, { x: active.origin.x + dx / view.zoom, y: active.origin.y + dy / view.zoom }))
    } else {
      setView(current => ({ ...current, x: active.origin.x + dx, y: active.origin.y + dy }))
    }
  }

  function endDrag(event: PointerEvent<HTMLElement>) {
    if (drag.current?.pointer !== event.pointerId) return
    suppressClick.current = Boolean(drag.current.table && drag.current.moved)
    drag.current = null
  }

  function zoomBy(factor: number) {
    const center = { x: (canvas.current?.clientWidth ?? 0) / 2, y: (canvas.current?.clientHeight ?? 0) / 2 }
    setView(current => {
      const zoom = Math.max(.1, Math.min(2.5, current.zoom * factor))
      const ratio = zoom / current.zoom
      return { zoom, x: center.x - (center.x - current.x) * ratio, y: center.y - (center.y - current.y) * ratio }
    })
  }

  function fit() {
    if (!canvas.current || positions.size === 0) return
    const points = [...positions.values()]
    const left = Math.min(...points.map(point => point.x)) - 48
    const top = Math.min(...points.map(point => point.y)) - 48
    const width = Math.max(...points.map(point => point.x)) + CARD_WIDTH + 48 - left
    const height = Math.max(...points.map(point => point.y)) + CARD_HEIGHT + 48 - top
    const { clientWidth, clientHeight } = canvas.current
    const zoom = Math.min(1.2, clientWidth / width, clientHeight / height)
    setView({ zoom, x: (clientWidth - width * zoom) / 2 - left * zoom, y: (clientHeight - height * zoom) / 2 - top * zoom })
  }

  return (
    <section ref={section} className="flex min-h-0 min-w-0 flex-1 flex-col overflow-auto px-3 pb-3 sm:px-5">
      <div className="flex flex-wrap items-center gap-2 py-3">
        <label className="flex h-9 min-w-0 items-center gap-2 rounded-md bg-muted px-3 text-sm">
          <Search size={15} className="shrink-0 text-muted-foreground" />
          <input
            aria-label="Find a table in the schema"
            placeholder="Find a table"
            value={query}
            onChange={event => { setQuery(event.target.value); select('') }}
            className="min-w-0 bg-transparent outline-none"
          />
        </label>
        {focus && <button type="button" className="studio-utility" onClick={() => select('')}>All tables</button>}
        {inspect && inspect !== focus && <button type="button" className="studio-utility" onClick={() => select(inspect)}>Focus relationships</button>}
        {catalog.has(inspect) && <button type="button" className="studio-utility" onClick={() => openTable(inspect)}>Open table schema</button>}
        <span className="text-xs text-muted-foreground">{inspect ? `${related.length} relationships for ${inspect}` : `${graph.tables.length} tables · ${graph.relationships.length} relationships`}</span>
        {pageCount > 1 && <div className="ml-auto flex items-center gap-2 text-xs">
          <button type="button" className="studio-utility" aria-label="Previous graph page" disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}><ArrowLeft size={14} /></button>
          <span>{currentPage + 1} / {pageCount}</span>
          <button type="button" className="studio-utility" aria-label="Next graph page" disabled={currentPage + 1 === pageCount} onClick={() => setPage(currentPage + 1)}><ArrowRight size={14} /></button>
        </div>}
      </div>
      {schemaCoverageNote[graph.coverage] && <p className="mb-3 text-xs text-muted-foreground">{schemaCoverageNote[graph.coverage]}</p>}
      {names.length === 0 ? <p className="p-5 text-sm text-muted-foreground">{query ? 'No tables match your search.' : 'No tables were discovered.'}</p> : <>
        <div
          ref={canvas}
          onPointerDown={event => beginDrag(event)}
          onPointerMove={moveDrag}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          onLostPointerCapture={endDrag}
          className="relative min-h-[340px] flex-1 touch-none cursor-grab overflow-hidden rounded-xl bg-muted/30 shadow-sm active:cursor-grabbing"
          style={{ height: 'min(65vh, 800px)', minHeight: 'min(55vh, 560px)', backgroundImage: 'radial-gradient(var(--studio-hairline) 1px, transparent 1px)', backgroundPosition: `${view.x}px ${view.y}px`, backgroundSize: `${20 * view.zoom}px ${20 * view.zoom}px` }}
        >
          <div className="pointer-events-none absolute inset-0 origin-top-left" style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.zoom})` }}>
            <svg className="absolute inset-0 overflow-visible" width="100%" height="100%" aria-label="Foreign key relationships">
              <defs>
                <marker id={arrowId} markerWidth="9" markerHeight="9" refX="8" refY="4.5" orient="auto">
                  <path d="M0 0L9 4.5L0 9L2.5 4.5Z" fill="context-stroke" />
                </marker>
              </defs>
              {edges.map((edge, index) => {
                const siblings = parallel.get(pair(edge))!
                const lane = (siblings.indexOf(edge) - (siblings.length - 1) / 2) * 11
                const curve = relationshipCurve(positions.get(edge.table)!, positions.get(edge.referenced_table)!, lane, edge.table === edge.referenced_table)
                const active = edge === selectedEdge
                const connected = inspect === edge.table || inspect === edge.referenced_table
                const label = edge.name || `${edge.table} → ${edge.referenced_table}`
                const choose = () => { setSelected(edge.table); setSelectedEdge(edge) }
                return <g key={index} className={active ? 'text-primary' : connected ? 'text-primary/75' : 'text-muted-foreground/55'}>
                  <path d={curve.path} stroke="currentColor" strokeWidth={active ? 2.5 : 1.65} fill="none" markerEnd={`url(#${arrowId})`} />
                  <circle cx={curve.start.x} cy={curve.start.y} r={active ? 4 : 3} fill="currentColor" />
                  <path
                    d={curve.path}
                    stroke="transparent"
                    strokeWidth={15}
                    fill="none"
                    className="pointer-events-auto cursor-pointer hover:stroke-primary/20 focus-visible:stroke-primary/30"
                    role="button"
                    tabIndex={0}
                    aria-label={label}
                    aria-pressed={active}
                    onPointerDown={event => event.stopPropagation()}
                    onClick={choose}
                    onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); choose() } }}
                  ><title>{label}</title></path>
                </g>
              })}
            </svg>
            {names.map(name => {
              const point = positions.get(name)!
              return <button
                key={name}
                type="button"
                aria-pressed={name === inspect}
                aria-label={`${name}. Select to inspect. Use arrow keys to move.`}
                title={name}
                onPointerDown={event => beginDrag(event, name, point)}
                onClick={event => {
                  if (event.detail && suppressClick.current) return
                  setSelected(name)
                  setSelectedEdge(null)
                }}
                onKeyDown={event => {
                  const delta = { ArrowUp: [0, -16], ArrowDown: [0, 16], ArrowLeft: [-16, 0], ArrowRight: [16, 0] }[event.key]
                  if (!delta) return
                  event.preventDefault()
                  setMovedTables(current => new Map(current).set(name, { x: point.x + delta[0], y: point.y + delta[1] }))
                }}
                className={`pointer-events-auto absolute flex touch-none cursor-grab select-none items-center gap-3 rounded-xl bg-card px-3.5 text-left shadow-md active:cursor-grabbing ${name === inspect ? 'ring-2 ring-primary' : 'ring-1 ring-foreground/10 hover:ring-primary/45'}`}
                style={{ width: CARD_WIDTH, height: CARD_HEIGHT, left: point.x, top: point.y }}
              >
                <span className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-primary/10 text-primary"><Database size={17} /></span>
                <span className="min-w-0">
                  <span className="block truncate text-sm font-semibold">{name}</span>
                  <span className="block text-xs text-muted-foreground">{catalog.has(name) ? `${catalog.get(name)} columns` : 'External table'}</span>
                </span>
              </button>
            })}
          </div>
          {selectedEdge && (
            <aside className="absolute right-3 top-3 w-64 max-w-[calc(100%-1.5rem)] cursor-default rounded-xl bg-card p-3 text-xs shadow-md ring-1 ring-foreground/10" onPointerDown={event => event.stopPropagation()}>
              <div className="flex items-start justify-between gap-2">
                <p className="break-all font-semibold">{selectedEdge.name || 'Foreign key'}</p>
                <button type="button" className="text-muted-foreground hover:text-foreground" aria-label="Close relationship details" onClick={() => setSelectedEdge(null)}><X size={15} /></button>
              </div>
              <dl className="mt-2 space-y-1.5">
                <div><dt className="text-muted-foreground">From</dt><dd className="break-words font-mono">{selectedEdge.table} ({selectedEdge.columns.join(', ')})</dd></div>
                <div><dt className="text-muted-foreground">References</dt><dd className="break-words font-mono">{selectedEdge.referenced_table} ({selectedEdge.referenced_columns?.map(column => column ?? 'referenced key').join(', ')})</dd></div>
              </dl>
            </aside>
          )}
          <div className="absolute bottom-3 left-3 flex items-center gap-1 rounded-lg bg-card p-1 text-xs shadow-md" onPointerDown={event => event.stopPropagation()}>
            <button type="button" className="p-2 hover:text-primary" aria-label="Zoom out" title="Zoom out" onClick={() => zoomBy(1 / 1.2)}><Minus size={15} /></button>
            <span className="w-10 text-center tabular-nums">{Math.round(view.zoom * 100)}%</span>
            <button type="button" className="p-2 hover:text-primary" aria-label="Zoom in" title="Zoom in" onClick={() => zoomBy(1.2)}><Plus size={15} /></button>
            <button type="button" className="p-2 hover:text-primary" aria-label="Fit tables to view" title="Fit to view" onClick={fit}><Maximize size={15} /></button>
            <button type="button" className="p-2 hover:text-primary" aria-label="Reset table positions" title="Reset layout" onClick={() => { setMovedTables(new Map()); setView({ x: 0, y: 0, zoom: 1 }) }}><RotateCcw size={15} /></button>
          </div>
        </div>
        {inspect ? (
          <div className="mt-3 divide-y divide-muted">
            {related.map((edge, index) => <div key={index} className={`flex flex-wrap items-center gap-x-2 gap-y-1 rounded-md px-2 py-2 text-xs ${edge === selectedEdge ? 'bg-primary/10' : ''}`}>
              <GitBranch size={14} className="text-primary" />
              <span className="font-medium">{edge.name || 'Foreign key'}</span>
              <button type="button" className="text-primary hover:underline" onClick={() => select(edge.table)}>{edge.table}</button>
              <span className="text-muted-foreground">({edge.columns.join(', ')})</span>
              <ArrowRight size={13} />
              <button type="button" className="text-primary hover:underline" onClick={() => select(edge.referenced_table)}>{edge.referenced_table}</button>
              <span className="text-muted-foreground">({edge.referenced_columns?.map(column => column ?? 'referenced key').join(', ')})</span>
            </div>)}
            {related.length === 0 && <p className="py-2 text-xs text-muted-foreground">No foreign keys were discovered for this table.</p>}
          </div>
        ) : <p className="mt-3 text-xs text-muted-foreground">Drag a table to move it, drag the canvas to pan, or select a relationship to inspect its columns.</p>}
      </>}
    </section>
  )
}
