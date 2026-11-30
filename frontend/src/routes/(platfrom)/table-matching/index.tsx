import { WorkspaceLoading } from '@/components/WorkspaceLoading'
import { CustomSelect } from '@/components/CustomSelect'
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { createFileRoute, Link, redirect, useNavigate } from '@tanstack/react-router'
import {
  Plus,
  RefreshCw,
  Search,
  X,
  Table2,
  ArrowRight,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  AlertTriangle,
} from 'lucide-react'
import { MappingRegistryActions } from '@/components/MappingRegistryActions'
import { authenticatedFetch, API_V1, authHeaders, resolveProjectId } from '../../../lib/api-config'

const API_BASE = API_V1
const PAGE_SIZES = [10, 25, 50, 100] as const

interface TablePairLite {
  source_table: string
  target_table: string
  matched_concepts?: string[]
}

interface TableMappingSet {
  table_mapping_set_id: string
  project_id: string
  name?: string
  source_system_id: string
  target_system_id: string
  version_tag: string
  status: string
  content_hash?: string | null
  pairs?: TablePairLite[]
  created_at: number
}

function fmtDate(ts?: number): string {
  if (!ts) return '—'
  try {
    return new Date(ts * 1000).toLocaleDateString(undefined, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    })
  } catch {
    return '—'
  }
}

function relTime(ts?: number): string {
  if (!ts) return '—'
  const diffMs = Date.now() - ts * 1000
  const s = Math.floor(diffMs / 1000)
  if (s < 60) return 'just now'
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ago`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h}h ago`
  const d = Math.floor(h / 24)
  if (d < 30) return `${d}d ago`
  return fmtDate(ts)
}

export const Route = createFileRoute('/(platfrom)/table-matching/')({
  validateSearch: (search: Record<string, unknown>): { project_id?: string; view?: "pairs" } => ({
    project_id:
      typeof search.project_id === 'string' && search.project_id.trim()
        ? search.project_id
        : undefined,
    view: search.view === "pairs" ? "pairs" : undefined,
  }),
  beforeLoad: ({ search }) => {
    if (search.view !== "pairs") {
      throw redirect({ to: "/schema-mapping", search: { project_id: search.project_id }, replace: true })
    }
  },
  component: TableMatchingPage,
})

function TableMatchingPage() {
  const navigate = useNavigate()
  const { project_id } = Route.useSearch()
  const projectId = resolveProjectId(project_id)

  const [sets, setSets] = useState<TableMappingSet[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [search, setSearch] = useState('')
  const [statusFilter, setStatusFilter] = useState<string>('ALL')
  const [page, setPage] = useState(0)
  const [pageSize, setPageSize] = useState<number>(25)

  const scrollRef = useRef<HTMLDivElement>(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const refresh = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const res = await authenticatedFetch(
        `${API_BASE}/mapping-sets/${encodeURIComponent(projectId)}/table-pairs`,
        { headers: authHeaders() }
      )
      if (!res.ok) {
        const body = await res.json().catch(() => ({}))
        throw new Error(body?.detail || `Load failed (${res.status})`)
      }
      const data = await res.json()
      if (mountedRef.current) {
        setSets(Array.isArray(data) ? data : [])
      }
    } catch (e: any) {
      const msg = e?.message || 'Failed to load table-pair sets'
      if (mountedRef.current) {
        setError(msg)
      }
    } finally {
      if (mountedRef.current) setLoading(false)
    }
  }, [projectId])

  useEffect(() => {
    void refresh()
  }, [refresh])

  useEffect(() => {
    setPage(0)
    scrollRef.current?.scrollTo({ top: 0 })
  }, [search, statusFilter, pageSize])

  const changeSet = async (setId: string, method: 'PATCH' | 'DELETE', name?: string) => {
    const response = await authenticatedFetch(
      `${API_BASE}/mapping-sets/${encodeURIComponent(projectId)}/table-pairs/${encodeURIComponent(setId)}`,
      { method, headers: authHeaders(), body: name === undefined ? undefined : JSON.stringify({ name }) },
    )
    const result = await response.json().catch(() => ({}))
    if (!response.ok) throw new Error(typeof result.detail === 'string' ? result.detail : result.error?.message || 'Could not update the table mapping.')
    setSets(previous => method === 'DELETE'
      ? previous.filter(set => set.table_mapping_set_id !== setId)
      : previous.map(set => set.table_mapping_set_id === setId ? result : set))
  }

  const statuses = useMemo(() => {
    const s = new Set<string>()
    sets.forEach((item) => {
      if (item.status) s.add(item.status.toUpperCase())
    })
    return Array.from(s).sort()
  }, [sets])

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    return sets.filter((s) => {
      if (
        statusFilter !== 'ALL' &&
        (s.status || 'DRAFT').toUpperCase() !== statusFilter
      ) {
        return false
      }
      if (!q) return true
      return (
        (s.name || '').toLowerCase().includes(q) ||
        s.table_mapping_set_id.toLowerCase().includes(q) ||
        s.source_system_id.toLowerCase().includes(q) ||
        s.target_system_id.toLowerCase().includes(q) ||
        (s.pairs || []).some(
          (p) =>
            p.source_table.toLowerCase().includes(q) ||
            p.target_table.toLowerCase().includes(q)
        )
      )
    })
  }, [sets, search, statusFilter])

  const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize))
  const visible = useMemo(() => {
    const start = page * pageSize
    return filtered.slice(start, start + pageSize)
  }, [filtered, page, pageSize])

  useEffect(() => {
    if (page > totalPages - 1) setPage(Math.max(0, totalPages - 1))
  }, [page, totalPages])

  const hasFilters = search.trim().length > 0 || statusFilter !== 'ALL'

  const openSet = (setId: string) => {
    navigate({
      to: '/table-matching/$id',
      params: { id: setId },
      search: { project_id: projectId },
    })
  }

  return (
    <div className="min-h-[calc(100vh-4rem)] bg-background">
      <div className="mx-auto w-full min-w-0 max-w-6xl px-1 py-4 sm:px-4 sm:py-6 lg:px-6">
        {/* ── Header ────────────────────────────────────── */}
        <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3 mb-6">
          <div className="min-w-0">
            <h1 className="text-[22px] sm:text-[24px] font-semibold tracking-[-0.02em] text-foreground leading-tight">
              Table Mapping
            </h1>
            <p className="text-[13px] text-muted-foreground mt-1 max-w-2xl leading-relaxed">
              Start with table pairs, then map columns and apply transformations.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Link to="/schema-mapping" search={{ project_id: projectId }} className="studio-utility">Schema mappings</Link>
            <button
              type="button"
              onClick={() => void refresh()}
              disabled={loading}
              className="inline-flex items-center gap-1.5 h-9 px-3 rounded-lg border border-border bg-background text-[12px] font-medium text-foreground hover:bg-muted disabled:opacity-40 transition"
            >
              <RefreshCw
                className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`}
              />
              <span>Refresh</span>
            </button>
            <Link
              to="/table-matching/discover"
              search={{ project_id: projectId }}
              className="inline-flex items-center gap-1.5 h-9 px-3.5 rounded-lg bg-primary text-white text-[12px] font-medium hover:bg-[#0059b3] transition shadow-2xs"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>New Schema Mapping</span>
            </Link>
          </div>
        </div>

        {/* ── Error banner ──────────────────────────────── */}
        {error && (
          <div className="mb-4 flex items-start gap-2.5 rounded-lg border border-rose-200 bg-rose-50/70 px-3.5 py-2.5 text-[12px] text-rose-800">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-rose-600" />
            <span className="flex-1 break-words leading-relaxed">{error}</span>
            <button
              type="button"
              onClick={() => void refresh()}
              className="shrink-0 px-2 py-0.5 rounded border border-rose-200 bg-background text-[11px] font-semibold text-rose-700 hover:bg-rose-50"
            >
              Retry
            </button>
            <button
              type="button"
              onClick={() => setError(null)}
              className="shrink-0 text-rose-500 hover:text-rose-900"
              aria-label="Dismiss error"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {/* ── Toolbar ───────────────────────────────────── */}
        <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 mb-4">
          <div className="relative flex-1 min-w-0">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-muted-foreground pointer-events-none" />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search by set name, ID, system, or table name…"
              className="w-full h-9 pl-8 pr-8 rounded-lg border border-border bg-background text-[12px] text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary transition"
            />
            {search && (
              <button
                type="button"
                onClick={() => setSearch('')}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                aria-label="Clear search"
              >
                <X className="w-3 h-3" />
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {statuses.length > 0 && (
              <CustomSelect value={statusFilter} label="Filter by status" onChange={setStatusFilter}
                options={[{ value: 'ALL', label: 'All statuses' }, ...statuses]} />
            )}

            <div className="flex items-center gap-1.5">
              <span className="hidden sm:inline text-[11px] text-muted-foreground">
                Rows
              </span>
              <CustomSelect value={String(pageSize)} label="Rows per page" options={PAGE_SIZES.map(String)} onChange={(value) => setPageSize(Number(value))} />
            </div>
          </div>
        </div>

        {/* ── Table ─────────────────────────────────────── */}
        <div
          ref={scrollRef}
          className="studio-panel overflow-hidden"
        >
          {/* Table header */}
          <div className="hidden xl:grid grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)_4rem_5rem_16rem] gap-3 px-5 py-2.5 border-b border-border bg-background text-[10px] font-bold uppercase tracking-wider text-muted-foreground">
            <span>Pair set</span>
            <span>Systems</span>
            <span className="text-center">Tables</span>
            <span className="text-center">Version</span>
            <span className="text-right">Actions</span>
          </div>

          {loading && sets.length === 0 ? (
            <WorkspaceLoading label="Loading table mappings…" embedded />
          ) : filtered.length === 0 ? (
            <EmptyState
              projectId={projectId}
              hasSets={sets.length > 0}
              hasFilters={hasFilters}
              search={search}
              onClear={() => {
                setSearch('')
                setStatusFilter('ALL')
              }}
            />
          ) : (
            <div className="divide-y divide-border">
              {visible.map((s) => {
                const displayName = s.name || s.table_mapping_set_id
                const pairCount = s.pairs?.length || 0
                const statusUpper = (s.status || 'DRAFT').toUpperCase()

                return (
                  <div
                    key={s.table_mapping_set_id}
                    onClick={() => openSet(s.table_mapping_set_id)}
                    role="button"
                    tabIndex={0}
                    onKeyDown={(e) => {
                      if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                        e.preventDefault()
                        openSet(s.table_mapping_set_id)
                      }
                    }}
                    className="group grid cursor-pointer grid-cols-1 items-start gap-2 px-4 py-3.5 transition hover:bg-muted/70 sm:px-5 md:items-center md:gap-3 xl:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)_4rem_5rem_16rem]"
                  >
                    {/* Name + ID */}
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-[13px] font-semibold text-foreground break-words group-hover:text-primary transition-colors">
                          {displayName}
                        </span>
                        <span
                          className={`text-[9.5px] font-mono font-semibold uppercase px-1.5 py-0.5 rounded border shrink-0 ${
                            statusUpper === 'APPROVED'
                              ? 'border-emerald-200 bg-emerald-50/60 text-emerald-700'
                              : 'border-border bg-background text-muted-foreground'
                          }`}
                        >
                          {statusUpper}
                        </span>
                      </div>
                      {s.name && s.name !== s.table_mapping_set_id && (
                        <p className="text-[10.5px] text-muted-foreground font-mono mt-0.5 break-all">
                          {s.table_mapping_set_id}
                        </p>
                      )}

                      {/* Mobile-only meta row */}
                      <div className="xl:hidden flex flex-wrap items-center gap-x-2.5 gap-y-1 mt-2 text-[11px] text-muted-foreground font-mono">
                        <span className="break-all">
                          {s.source_system_id} → {s.target_system_id}
                        </span>
                        <span className="text-muted-foreground">·</span>
                        <span>
                          {pairCount} {pairCount === 1 ? 'table' : 'tables'}
                        </span>
                        <span className="text-muted-foreground">·</span>
                        <span>v{s.version_tag}</span>
                      </div>
                    </div>

                    {/* Systems (desktop) */}
                    <div className="hidden xl:flex items-center gap-1.5 min-w-0 text-[11px] text-muted-foreground font-mono">
                      <span className="break-all">{s.source_system_id}</span>
                      <ArrowRight className="w-3 h-3 text-muted-foreground shrink-0" />
                      <span className="break-all">{s.target_system_id}</span>
                    </div>

                    {/* Table count */}
                    <div className="hidden xl:flex items-center justify-center">
                      <span className="inline-flex items-center gap-1.5 text-[11.5px] font-mono text-foreground">
                        <Table2 className="w-3.5 h-3.5 text-muted-foreground" />
                        {pairCount}
                      </span>
                    </div>

                    {/* Version + created */}
                    <div className="hidden xl:block text-center">
                      <span className="font-mono text-[11px] font-medium text-foreground">
                        v{s.version_tag}
                      </span>
                      <p className="text-[10px] text-muted-foreground mt-0.5">
                        {relTime(s.created_at)}
                      </p>
                    </div>

                    {/* Actions */}
                    <div
                      className="flex items-center flex-wrap justify-start gap-2 pt-1 xl:justify-end xl:pt-0"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <Link
                        to="/table-matching/$id"
                        params={{ id: s.table_mapping_set_id }}
                        search={{ project_id: projectId }}
                        className="inline-flex items-center gap-1.5 whitespace-nowrap px-2 py-1.5 text-xs font-medium text-primary hover:bg-muted transition"
                        title="Open Table Mapping"
                        aria-label={`Open ${displayName}`}
                      >
                        Open <ArrowRight className="w-3.5 h-3.5" />
                      </Link>
                      <MappingRegistryActions name={displayName}
                        onRename={name => changeSet(s.table_mapping_set_id, 'PATCH', name)}
                        onDelete={() => changeSet(s.table_mapping_set_id, 'DELETE')} />
                    </div>
                  </div>
                )
              })}
            </div>
          )}

          {/* Footer / pagination */}
          {filtered.length > 0 && (
            <div className="flex flex-col sm:flex-row items-center justify-between gap-2 px-4 sm:px-5 py-2.5 border-t border-border bg-background">
              <span className="text-[11px] text-muted-foreground font-mono">
                {page * pageSize + 1}–
                {Math.min(filtered.length, (page + 1) * pageSize)} of{' '}
                {filtered.length}
                {hasFilters && ` (filtered from ${sets.length})`}
              </span>
              <Pagination
                page={page}
                totalPages={totalPages}
                onPage={setPage}
              />
            </div>
          )}
        </div>

        {/* Empty-set helper */}
        {!loading && sets.length === 0 && !error && (
          <p className="mt-4 text-[11.5px] text-muted-foreground text-center">
            Pair sets define which source tables map to which target tables.
            Run{' '}
            <span className="font-medium text-muted-foreground">Match tables</span>{' '}
            to generate your first set.
          </p>
        )}
      </div>
    </div>
  )
}

function EmptyState({
  projectId,
  hasSets,
  hasFilters,
  search,
  onClear,
}: {
  projectId: string
  hasSets: boolean
  hasFilters: boolean
  search: string
  onClear: () => void
}) {
  return (
    <div className="px-6 py-16 text-center">
      <div className="w-11 h-11 rounded-lg border border-border bg-background flex items-center justify-center mx-auto mb-4">
        <Table2 className="w-5 h-5 text-muted-foreground" />
      </div>
      <h3 className="text-[14px] font-semibold text-foreground">
        {hasSets ? 'No matching pair sets' : 'No table-pair sets yet'}
      </h3>
      <p className="text-[12px] text-muted-foreground mt-1 max-w-sm mx-auto leading-relaxed">
        {hasSets
          ? search
            ? `No sets match "${search}". Try a different term.`
            : 'No sets match the selected status filter.'
          : 'Define which source tables map to which target tables to start column-level matching.'}
      </p>
      <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
        {hasSets || hasFilters ? (
          <button
            type="button"
            onClick={onClear}
            className="inline-flex items-center gap-1.5 h-9 px-3.5 rounded-lg border border-border bg-background text-[12px] font-medium text-foreground hover:bg-muted transition"
          >
            <X className="w-3.5 h-3.5" />
            Clear filters
          </button>
        ) : (
          <Link
            to="/table-matching/discover"
            search={{ project_id: projectId }}
            className="inline-flex items-center gap-1.5 h-9 px-3.5 rounded-lg bg-primary text-white text-[12px] font-medium hover:bg-[#0059b3] transition"
          >
            <Plus className="w-3.5 h-3.5" />
            Match tables
          </Link>
        )}
      </div>
    </div>
  )
}

function Pagination({
  page,
  totalPages,
  onPage,
}: {
  page: number
  totalPages: number
  onPage: (p: number) => void
}) {
  if (totalPages <= 1) return null

  const pageNumbers = useMemo(() => {
    const out: (number | '…')[] = []
    for (let i = 0; i < totalPages; i++) {
      if (i === 0 || i === totalPages - 1 || Math.abs(i - page) <= 1) {
        out.push(i)
      } else if (out[out.length - 1] !== '…') {
        out.push('…')
      }
    }
    return out
  }, [page, totalPages])

  return (
    <div className="flex flex-wrap items-center justify-center gap-0.5">
      <PageBtn
        disabled={page === 0}
        onClick={() => onPage(0)}
        title="First page"
      >
        <ChevronsLeft className="w-3.5 h-3.5" />
      </PageBtn>
      <PageBtn
        disabled={page === 0}
        onClick={() => onPage(page - 1)}
        title="Previous page"
      >
        <ChevronLeft className="w-3.5 h-3.5" />
      </PageBtn>

      {pageNumbers.map((n, i) =>
        n === '…' ? (
          <span
            key={`e-${i}`}
            className="px-1.5 text-[11px] text-muted-foreground font-mono"
          >
            …
          </span>
        ) : (
          <button
            key={n}
            type="button"
            onClick={() => onPage(n)}
            className={`min-w-[24px] h-6 px-1.5 rounded text-[11px] font-mono transition ${
              n === page
                ? 'bg-primary text-white font-semibold'
                : 'text-muted-foreground hover:bg-muted'
            }`}
          >
            {n + 1}
          </button>
        )
      )}

      <PageBtn
        disabled={page >= totalPages - 1}
        onClick={() => onPage(page + 1)}
        title="Next page"
      >
        <ChevronRight className="w-3.5 h-3.5" />
      </PageBtn>
      <PageBtn
        disabled={page >= totalPages - 1}
        onClick={() => onPage(totalPages - 1)}
        title="Last page"
      >
        <ChevronsRight className="w-3.5 h-3.5" />
      </PageBtn>
    </div>
  )
}

function PageBtn({
  children,
  disabled,
  onClick,
  title,
}: {
  children: React.ReactNode
  disabled?: boolean
  onClick: () => void
  title: string
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      title={title}
      className="p-1 rounded text-muted-foreground hover:bg-muted disabled:opacity-30 disabled:cursor-not-allowed transition"
    >
      {children}
    </button>
  )
}
