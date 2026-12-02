import { ConnectorSchemaGraph, schemaCoverageNote } from '@/components/ConnectorSchemaGraph'
import { WorkspaceLoading } from '@/components/WorkspaceLoading'
import { useCallback, useEffect, useRef, useState } from 'react'
import { createFileRoute, Link, useNavigate } from '@tanstack/react-router'
import {
  Loader2,
  ArrowLeft,
  Pencil,
  Trash2,
  Search,
  Table2,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  KeyRound,
  RefreshCw,
  AlertCircle,
  AlertTriangle,
  Columns3,
  Rows3,
  Copy,
  Check,
  X,
  Database,
  Hash,
  GitBranch,
  Ellipsis,
  Activity,
} from 'lucide-react'
import { ConnectorTechLogo } from '../../../../components/ConnectorTechLogo'
import { ConfirmDeleteModal } from '../../../../components/ConfirmDeleteModal'
import { CustomSelect } from '../../../../components/CustomSelect'
import { ApiError } from '../../../../lib/authApi'
import { systemsApi, type SystemItem, type TableSchemaResponse } from '../../../../lib/api/systemsApi'

export const Route = createFileRoute('/(platfrom)/connectors/$systemId/')({
  component: ConnectorInspectorPage,
})

const TABLE_PAGE_SIZES = [
  { value: '25', label: '25 / pg' },
  { value: '50', label: '50 / pg' },
  { value: '100', label: '100 / pg' },
  { value: '250', label: '250 / pg' },
]


const ROW_PAGE_SIZES = [
  { value: '25', label: '25 rows' },
  { value: '50', label: '50 rows' },
  { value: '100', label: '100 rows' },
  { value: '250', label: '250 rows' },
]

function formatCompactCount(n: number): string {
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(1)}B`
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 10_000) return `${(n / 1_000).toFixed(1)}K`
  return n.toLocaleString()
}

function ConnectorInspectorPage() {
  const { systemId } = Route.useParams()
  const navigate = useNavigate()

  // Connector metadata
  const [system, setSystem] = useState<SystemItem | null>(null)
  const [loadingSystem, setLoadingSystem] = useState(true)
  const [checking, setChecking] = useState(false)
  const [health, setHealth] = useState<{ message: string; ok: boolean } | null>(null)
  const [systemError, setSystemError] = useState<string | null>(null)

  // Delete modal state
  const [showDeleteModal, setShowDeleteModal] = useState(false)
  const [deleting, setDeleting] = useState(false)


  // Server-side paginated tables state
  const [tableQuery, setTableQuery] = useState('')
  const [debouncedTableQuery, setDebouncedTableQuery] = useState('')
  const [tableOffset, setTableOffset] = useState(0)
  const [tableLimit, setTableLimit] = useState(50)
  const [tablePageInput, setTablePageInput] = useState('1')
  const [tables, setTables] = useState<
    { name: string; row_count: number; column_count: number }[]
  >([])
  const [totalTables, setTotalTables] = useState(0)
  const [loadingTables, setLoadingTables] = useState(true)
  const [tablesError, setTablesError] = useState<string | null>(null)

  // Active selected table + tabs
  const [selectedTable, setSelectedTable] = useState<string>('')
  const selectedTableRef = useRef<string>('')
  selectedTableRef.current = selectedTable

  const [activeTab, setActiveTab] = useState<'records' | 'schema'>('records')

  // Schema & paginated records state
  const [schema, setSchema] = useState<TableSchemaResponse | null>(null)
  const [graphOpen, setGraphOpen] = useState(false)
  const [graphVisitedFor, setGraphVisitedFor] = useState('')
  const columns = schema?.columns ?? []
  const [rows, setRows] = useState<Record<string, unknown>[]>([])
  const [rowOffset, setRowOffset] = useState(0)
  const [rowLimit, setRowLimit] = useState(50)
  const [rowPageInput, setRowPageInput] = useState('1')
  const [rowTotal, setRowTotal] = useState<number | null>(null)
  const [hasMoreRows, setHasMoreRows] = useState(false)
  const [rowWarning, setRowWarning] = useState<string | null>(null)
  const [loadingData, setLoadingData] = useState(false)
  const [dataError, setDataError] = useState<string | null>(null)
  const [columnFilter, setColumnFilter] = useState('')

  // Row JSON inspector & copy state
  const [inspectedRow, setInspectedRow] = useState<Record<string, unknown> | null>(
    null
  )
  const [copiedId, setCopiedId] = useState(false)
  const [copiedJson, setCopiedJson] = useState(false)

  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedTableQuery(tableQuery)
      setTableOffset(0)
    }, 250)
    return () => clearTimeout(timer)
  }, [tableQuery])

  useEffect(() => {
    setTablePageInput(String(Math.floor(tableOffset / tableLimit) + 1))
  }, [tableOffset, tableLimit])

  useEffect(() => {
    setRowPageInput(String(Math.floor(rowOffset / rowLimit) + 1))
  }, [rowOffset, rowLimit])

  useEffect(() => {
    let cancelled = false
    setLoadingSystem(true)
    setSelectedTable('')
    setGraphOpen(false)
    setRowOffset(0)
    setRows([])
    setSchema(null)
    setSystemError(null)
    systemsApi
      .get(systemId)
      .then((sys) => { if (!cancelled) setSystem(sys) })
      .catch((err) => {
        if (!cancelled) setSystemError(
          err instanceof ApiError ? err.message : 'Connector not found.'
        )
      })
      .finally(() => { if (!cancelled) setLoadingSystem(false) })
    return () => { cancelled = true }
  }, [systemId])

  const fetchTables = useCallback(async (signal?: AbortSignal) => {
    setLoadingTables(true)
    setTablesError(null)
    try {
      const res = await systemsApi.listTables(
        systemId,
        debouncedTableQuery,
        tableOffset,
        tableLimit, signal,
      )
      if (signal?.aborted) return
      const list = res.tables || []
      setTables(list)
      setTotalTables(res.total ?? list.length)

      if (list.length > 0 && !selectedTableRef.current) {
        setSelectedTable(list[0].name)
      }
    } catch (err) {
      if (signal?.aborted) return
      setTables([])
      setTotalTables(0)
      setTablesError(
        err instanceof ApiError
          ? err.message
          : 'Failed to discover tables from endpoint.'
      )
    } finally {
      if (!signal?.aborted) setLoadingTables(false)
    }
  }, [systemId, debouncedTableQuery, tableOffset, tableLimit])

  useEffect(() => {
    if (graphOpen) return
    const request = new AbortController()
    void fetchTables(request.signal)
    return () => request.abort()
  }, [fetchTables, graphOpen])

  const schemaCache = useRef(new Map<string, Awaited<ReturnType<typeof systemsApi.getTableSchema>>>())
  const pageCursors = useRef(new Map<string, string>())
  const fetchTableDetails = useCallback(async (signal?: AbortSignal) => {
    if (!selectedTable || graphOpen) return
    const key = JSON.stringify([systemId, selectedTable])
    setLoadingData(true)
    setDataError(null)
    setRowWarning(null)
    try {
      if (activeTab === 'schema') {
        const schema = schemaCache.current.get(key) ?? await systemsApi.getTableSchema(systemId, selectedTable, signal)
        if (signal?.aborted) return
        schemaCache.current.set(key, schema)
        setSchema(schema)
      } else {
        const cursorKey = (offset: number) => JSON.stringify([systemId, selectedTable, rowLimit, offset])
        const page = await systemsApi.previewTableRows(systemId, selectedTable, rowOffset, rowLimit, signal, pageCursors.current.get(cursorKey(rowOffset)))
        if (signal?.aborted) return
        if (page.next_cursor) {
          if (pageCursors.current.size >= 250) pageCursors.current.clear()
          pageCursors.current.set(cursorKey(rowOffset + rowLimit), page.next_cursor)
        } else {
          pageCursors.current.delete(cursorKey(rowOffset + rowLimit))
        }
        setRows(page.rows || [])
        setRowWarning(page.warning || null)
        setRowTotal(page.total ?? null)
        setHasMoreRows(Boolean(page.has_more))
      }
    } catch (error) {
      if (signal?.aborted) return
      setDataError(error instanceof Error ? error.message : 'Could not read this table.')
    } finally {
      if (!signal?.aborted) setLoadingData(false)
    }
  }, [systemId, selectedTable, rowOffset, rowLimit, activeTab, graphOpen])

  const [revision, setRevision] = useState(0)
  useEffect(() => {
    const request = new AbortController()
    void fetchTableDetails(request.signal)
    return () => request.abort()
  }, [fetchTableDetails, revision])

  async function ping() {
    if (!system || checking) return
    setChecking(true)
    setHealth(null)
    try {
      const reply = await systemsApi.ping(system.system_id, system.connector_type)
      setHealth({ message: reply.message, ok: reply.status === 'SUCCESS' })
    } catch (error) {
      setHealth({ message: error instanceof Error ? error.message : 'Could not reach this database.', ok: false })
    } finally {
      setChecking(false)
    }
  }

  const handleSelectTable = (tableName: string) => {
    if (tableName === selectedTable) return
    setRows([])
    setSchema(null)
    setSelectedTable(tableName)
    setRowOffset(0)
    setColumnFilter('')
    setInspectedRow(null)
  }

  const handleCopySystemId = () => {
    if (!system) return
    navigator.clipboard.writeText(system.system_id)
    setCopiedId(true)
    setTimeout(() => setCopiedId(false), 1800)
  }

  const handleCopyJson = () => {
    if (!inspectedRow) return
    navigator.clipboard.writeText(JSON.stringify(inspectedRow, null, 2))
    setCopiedJson(true)
    setTimeout(() => setCopiedJson(false), 1800)
  }

  const confirmDelete = async () => {
    if (!system) return
    setDeleting(true)
    try {
      await systemsApi.delete(system.system_id)
      navigate({ to: '/connectors' })
    } finally {
      setDeleting(false)
    }
  }

  if (loadingSystem) return <WorkspaceLoading label="Loading connector…" layout="inspector" />

  if (systemError || !system) {
    return (
      <div className="rounded-xl border border-border bg-background p-10 text-center">
        <div className="mx-auto flex h-10 w-10 items-center justify-center rounded-full border border-rose-200 bg-rose-50">
          <AlertCircle className="h-5 w-5 text-rose-600" />
        </div>
        <p className="mt-3 text-[15px] font-semibold text-foreground">
          {systemError || 'Connector not found'}
        </p>
        <Link
          to="/connectors"
          className="mt-4 inline-flex h-8 items-center rounded-lg bg-primary px-4 text-[12.5px] font-medium text-white hover:bg-[#0059b3]"
        >
          Back to Connectors
        </Link>
      </div>
    )
  }

  const tableCurrentPage = Math.floor(tableOffset / tableLimit) + 1
  const tableTotalPages = Math.max(1, Math.ceil(totalTables / tableLimit))
  const canTablePrev = tableOffset > 0
  const canTableNext = tableOffset + tableLimit < totalTables

  const commitTablePageJump = () => {
    const parsed = parseInt(tablePageInput, 10)
    if (Number.isNaN(parsed)) {
      setTablePageInput(String(tableCurrentPage))
      return
    }
    const clamped = Math.min(Math.max(1, parsed), tableTotalPages)
    setTableOffset((clamped - 1) * tableLimit)
  }

  const rowCurrentPage = Math.floor(rowOffset / rowLimit) + 1
  const rowTotalPages =
    rowTotal !== null ? Math.max(1, Math.ceil(rowTotal / rowLimit)) : null
  const canRowPrev = rowOffset > 0
  const canRowNext =
    hasMoreRows || (rowTotal !== null && rowOffset + rowLimit < rowTotal)

  const commitRowPageJump = () => {
    const parsed = parseInt(rowPageInput, 10)
    if (Number.isNaN(parsed)) {
      setRowPageInput(String(rowCurrentPage))
      return
    }
    const maxPage = rowTotalPages ?? Math.max(1, parsed)
    const clamped = Math.min(Math.max(1, parsed), maxPage)
    setRowOffset((clamped - 1) * rowLimit)
  }

  const allRecordKeys =
    [...new Set(rows.flatMap((row) => Object.keys(row)))]

  const filteredRecordKeys = columnFilter.trim()
    ? allRecordKeys.filter((k) =>
        k.toLowerCase().includes(columnFilter.toLowerCase())
      )
    : allRecordKeys

  const filteredSchemaColumns = columnFilter.trim()
    ? columns.filter((c) =>
        c.name.toLowerCase().includes(columnFilter.toLowerCase())
      )
    : columns

  const constraintsByColumn = new Map<string, Set<string>>()
  for (const constraint of schema?.constraints ?? []) {
    if (constraint.kind === 'PRIMARY KEY' || constraint.kind === 'NOT NULL') continue
    for (const name of constraint.columns) {
      const kinds = constraintsByColumn.get(name) ?? new Set<string>()
      kinds.add(constraint.kind)
      constraintsByColumn.set(name, kinds)
    }
  }

  return (
    <div className="studio-connector-browser">
      <header className="studio-connector-toolbar">
        <div className="flex flex-wrap items-center justify-between gap-x-5 gap-y-3">
          <div className="flex min-w-0 items-center gap-3">
            <Link to="/connectors" title="Back to connectors" aria-label="Back to connectors" className="grid h-9 w-9 shrink-0 place-items-center rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground">
              <ArrowLeft size={17} />
            </Link>
            <span className="grid h-11 w-11 shrink-0 place-items-center rounded-xl bg-card shadow-sm ring-1 ring-foreground/5">
              <ConnectorTechLogo connectorType={system.connector_type} size="sm" />
            </span>
            <div className="min-w-0">
              <h1 className="truncate font-semibold leading-tight tracking-tight" title={system.name}>{system.name}</h1>
              <p className="mt-0.5 truncate text-xs text-muted-foreground">
                {system.connector_type} · {system.kind.toLowerCase()} · {system.environment}
              </p>
            </div>
          </div>

          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <div role="group" aria-label="Connector view" className="flex items-center gap-1 rounded-lg bg-muted/80 p-1">
              <button type="button" aria-pressed={!graphOpen} onClick={() => setGraphOpen(false)} className={`flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium ${!graphOpen ? 'bg-card text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'}`}>
                <Table2 size={14} /> Tables
              </button>
              <button type="button" aria-pressed={graphOpen} onClick={() => { setGraphVisitedFor(systemId); setGraphOpen(true) }} className={`flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium ${graphOpen ? 'bg-card text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'}`}>
                <GitBranch size={14} /> Schema graph
              </button>
            </div>
            <button type="button" title="Check connection" disabled={checking} onClick={ping} className="inline-flex h-9 items-center gap-2 rounded-lg px-2.5 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground">
              {checking ? <Loader2 size={15} className="animate-spin" /> : <Activity size={15} />}
              {checking ? 'Checking…' : 'Check connection'}
            </button>
            <details className="studio-connector-actions relative">
              <summary aria-label="Connector actions" title="Connector actions" className="grid h-9 w-9 cursor-pointer list-none place-items-center rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground [&::-webkit-details-marker]:hidden">
                <Ellipsis size={19} />
              </summary>
              <div className="absolute right-0 top-full z-20 mt-1 w-48 space-y-0.5 rounded-lg bg-card p-1.5 text-xs shadow-lg ring-1 ring-foreground/10">
                <button type="button" className="flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left hover:bg-muted" onClick={event => {
                  event.currentTarget.closest('details')?.removeAttribute('open')
                  schemaCache.current.clear()
                  pageCursors.current.clear()
                  if (!graphOpen) void fetchTables()
                  setRevision(value => value + 1)
                }}><RefreshCw size={14} /> Refresh metadata</button>
                <Link to="/connectors/$systemId/edit" params={{ systemId: system.system_id }} className="flex items-center gap-2 rounded-md px-2.5 py-2 hover:bg-muted">
                  <Pencil size={14} /> Configure connector
                </Link>
                <button type="button" onClick={handleCopySystemId} className="flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left hover:bg-muted">
                  {copiedId ? <Check size={14} /> : <Copy size={14} />}
                  {copiedId ? 'Copied connector ID' : 'Copy connector ID'}
                </button>
                <button type="button" className="flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left text-destructive hover:bg-destructive/10" onClick={event => {
                  event.currentTarget.closest('details')?.removeAttribute('open')
                  setShowDeleteModal(true)
                }}><Trash2 size={14} /> Delete connector</button>
              </div>
            </details>
          </div>
        </div>
      </header>

      {/* Main Split Inspector Workspace */}
      {health && <p role="status" className={`px-3 py-2 text-sm ${health.ok ? 'text-muted-foreground' : 'text-destructive'}`}>{health.message}</p>}
      {graphVisitedFor === systemId && (
        <div className={graphOpen ? 'flex min-h-0 flex-1' : 'hidden'}>
          <ConnectorSchemaGraph
            key={systemId}
            systemId={systemId}
            revision={revision}
            openTable={table => {
              handleSelectTable(table)
              setActiveTab('schema')
              setGraphOpen(false)
            }}
          />
        </div>
      )}
      {!graphOpen && (
      <div className="studio-connector-grid">
        {/* LEFT PANE: Server-Paginated Table Catalog */}
        <aside className="studio-connector-catalog">
          <div className="border-b border-border p-3 space-y-2">
            <div className="flex items-center justify-between">
              <span className="inline-flex items-center gap-1.5 text-[12px] font-semibold text-foreground">
                <Database className="h-3.5 w-3.5 text-primary" />
                Datasets
              </span>
              <span
                title={`${totalTables.toLocaleString()} total tables`}
                className="rounded border border-primary/20 bg-primary/[0.06] px-1.5 py-0.5 font-mono text-[10.5px] font-semibold text-primary"
              >
                {formatCompactCount(totalTables)}
              </span>
            </div>

            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground" />
              <input
                type="text"
                value={tableQuery}
                onChange={(e) => setTableQuery(e.target.value)}
                placeholder="Filter tables..."
                className="h-8 w-full rounded-lg border border-border bg-muted pl-8 pr-7 text-[12px] text-foreground placeholder:text-muted-foreground outline-none transition-colors focus:border-primary focus:bg-background"
              />
              {tableQuery && (
                <button
                  type="button"
                  onClick={() => setTableQuery('')}
                  className="absolute right-2 top-1/2 -translate-y-1/2 cursor-pointer text-muted-foreground hover:text-foreground"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>

            <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
              <div className="flex items-center gap-1 font-mono">
                <span>Pg</span>
                <input
                  type="text"
                  inputMode="numeric"
                  value={tablePageInput}
                  onChange={(e) => setTablePageInput(e.target.value)}
                  onBlur={commitTablePageJump}
                  onKeyDown={(e) => e.key === 'Enter' && commitTablePageJump()}
                  aria-label="Table catalog page number"
                  className="h-6 w-11 rounded border border-border bg-muted px-1 text-center font-mono text-[11px] text-foreground outline-none focus:border-primary focus:bg-background"
                />
                <span>/ {tableTotalPages.toLocaleString()}</span>
              </div>
              <div className="w-24">
                <CustomSelect
                  value={String(tableLimit)}
                  onChange={(v) => {
                    setTableLimit(Number(v))
                    setTableOffset(0)
                  }}
                  options={TABLE_PAGE_SIZES}
                />
              </div>
            </div>
          </div>

          <div className="studio-connector-catalog-scroll divide-y divide-muted">
            {loadingTables ? (
              <div className="space-y-1.5 p-1.5 animate-pulse">
                {[1, 2, 3, 4, 5, 6].map((n) => (
                  <div
                    key={n}
                    className="flex items-center justify-between rounded-lg px-2.5 py-2"
                  >
                    <div className="h-3.5 w-32 rounded bg-muted" />
                    <div className="h-3.5 w-8 rounded bg-muted" />
                  </div>
                ))}
              </div>
            ) : tablesError ? (
              <div className="m-1.5 rounded-lg border border-rose-200 bg-rose-50/80 p-3 text-[12px] text-rose-700 space-y-2">
                <p className="font-medium leading-snug">{tablesError}</p>
                <button
                  type="button"
                  onClick={() => { void fetchTables() }}
                  className="inline-flex h-7 cursor-pointer items-center rounded-md bg-rose-600 px-2.5 text-[11px] font-medium text-white hover:bg-rose-700"
                >
                  Retry Discovery
                </button>
              </div>
            ) : tables.length === 0 ? (
              <div className="px-4 py-10 text-center text-[12px] text-muted-foreground">
                {debouncedTableQuery
                  ? `No tables matching "${debouncedTableQuery}"`
                  : 'No tables discovered on this endpoint.'}
              </div>
            ) : (
              tables.map((t) => {
                return (
                  <button
                    key={t.name}
                    type="button"
                    onClick={() => handleSelectTable(t.name)}
                    aria-current={selectedTable === t.name ? 'true' : undefined}
                    className="studio-connector-table-choice flex w-full items-center justify-between gap-2 px-3 py-2 text-left"
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <Table2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      <span className="truncate text-[13px] font-medium">{t.name}</span>
                    </span>
                    <span title={`${t.row_count.toLocaleString()} rows`} className="studio-connector-row-count">
                      {formatCompactCount(t.row_count)}
                    </span>
                  </button>
                )
              })
            )}
          </div>

          <div className="flex items-center justify-between border-t border-border bg-muted px-3 py-2">
            <span className="font-mono text-[10.5px] text-muted-foreground">
              {totalTables === 0
                ? '0 datasets'
                : `${(tableOffset + 1).toLocaleString()}–${Math.min(
                    tableOffset + tables.length,
                    totalTables
                  ).toLocaleString()} of ${formatCompactCount(totalTables)}`}
            </span>

            <div className="flex items-center gap-1">
              <button
                type="button"
                disabled={!canTablePrev}
                onClick={() => setTableOffset(0)}
                title="First page"
                className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded border border-border bg-background text-foreground hover:bg-muted disabled:cursor-not-allowed disabled:opacity-40"
              >
                <ChevronsLeft className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                disabled={!canTablePrev}
                onClick={() =>
                  setTableOffset((prev) => Math.max(0, prev - tableLimit))
                }
                title="Previous page"
                className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded border border-border bg-background text-foreground hover:bg-muted disabled:cursor-not-allowed disabled:opacity-40"
              >
                <ChevronLeft className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                disabled={!canTableNext}
                onClick={() => setTableOffset((prev) => prev + tableLimit)}
                title="Next page"
                className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded border border-border bg-background text-foreground hover:bg-muted disabled:cursor-not-allowed disabled:opacity-40"
              >
                <ChevronRight className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                disabled={!canTableNext}
                onClick={() =>
                  setTableOffset(
                    Math.max(0, (tableTotalPages - 1) * tableLimit)
                  )
                }
                title="Last page"
                className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded border border-border bg-background text-foreground hover:bg-muted disabled:cursor-not-allowed disabled:opacity-40"
              >
                <ChevronsRight className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        </aside>

        {/* RIGHT PANE: Paginated Live Data Grid & Schema Definition */}
        <section className="studio-connector-data">
          {!selectedTable ? (
            <div className="flex studio-connector-empty flex-col items-center justify-center p-8 text-center">
              <div className="flex h-10 w-10 items-center justify-center rounded-xl border border-border bg-muted">
                <Table2 className="h-5 w-5 text-muted-foreground" />
              </div>
              <p className="mt-3 text-[14px] font-semibold text-foreground">
                Select a dataset to inspect
              </p>
              <p className="mt-1 max-w-sm text-[12.5px] text-muted-foreground">
                Choose any table or collection from the left sidebar to browse paginated records and physical column types.
              </p>
            </div>
          ) : (
            <>
              <div className="studio-connector-grid-toolbar flex flex-wrap items-center justify-between gap-2 px-3 py-2">
                <div className="flex flex-wrap items-center gap-3 min-w-0">
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-primary/10 text-primary">
                      <Hash className="h-3.5 w-3.5" />
                    </span>
                    <h2 className="truncate font-mono text-[14px] font-semibold text-foreground">
                      {selectedTable}
                    </h2>
                  </div>

                  <div className="studio-connector-tabs inline-flex" role="group" aria-label="Table view">
                    <button
                      type="button"
                      onClick={() => setActiveTab('records')}
                      aria-pressed={activeTab === 'records'}
                      className="studio-connector-tab"
                    >
                      <Rows3 className="h-3.5 w-3.5 text-primary" />
                      Records
                      {rowTotal !== null && (
                        <span className="font-mono text-[10.5px] text-muted-foreground">
                          {formatCompactCount(rowTotal)}
                        </span>
                      )}
                    </button>

                    <button
                      type="button"
                      onClick={() => setActiveTab('schema')}
                      aria-pressed={activeTab === 'schema'}
                      className="studio-connector-tab"
                    >
                      <Columns3 className="h-3.5 w-3.5 text-primary" />
                      Schema
                      <span className="font-mono text-[10.5px] text-muted-foreground">
                        {columns.length}
                      </span>
                    </button>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <div className="relative w-44">
                    <Search className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground" />
                    <input
                      type="text"
                      value={columnFilter}
                      onChange={(e) => setColumnFilter(e.target.value)}
                      placeholder="Filter columns..."
                      className="h-8 w-full rounded-lg border border-border bg-muted pl-8 pr-6 text-[12px] text-foreground placeholder:text-muted-foreground outline-none focus:border-primary focus:bg-background"
                    />
                    {columnFilter && (
                      <button
                        type="button"
                        onClick={() => setColumnFilter('')}
                        className="absolute right-2 top-1/2 -translate-y-1/2 cursor-pointer text-muted-foreground hover:text-foreground"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    )}
                  </div>

                  {activeTab === 'records' && (
                    <div className="w-28">
                      <CustomSelect
                        value={String(rowLimit)}
                        onChange={(v) => {
                          setRowLimit(Number(v))
                          setRowOffset(0)
                        }}
                        options={ROW_PAGE_SIZES}
                      />
                    </div>
                  )}
                </div>
              </div>

              {loadingData ? (
                <WorkspaceLoading label={activeTab === 'schema' ? 'Loading schema…' : 'Loading records…'} embedded />
              ) : dataError ? (
                <div className="flex studio-connector-empty flex-col items-center justify-center p-8 text-center space-y-3">
                  <div className="flex h-9 w-9 items-center justify-center rounded-full border border-rose-200 bg-rose-50">
                    <AlertCircle className="h-4 w-4 text-rose-600" />
                  </div>
                  <p className="max-w-md text-[13px] font-medium text-rose-700">
                    {dataError}
                  </p>
                  <button
                    type="button"
                    onClick={() => setRevision((value) => value + 1)}
                    className="cursor-pointer rounded-lg bg-primary px-4 py-1.5 text-[12px] font-medium text-white hover:bg-[#0059b3]"
                  >
                    Retry Query
                  </button>
                </div>
              ) : activeTab === 'schema' ? (
                <div className="studio-connector-table-scroll">
                  {schema && schemaCoverageNote[schema.coverage] && (
                    <p className="px-4 py-3 text-xs text-muted-foreground">{schemaCoverageNote[schema.coverage]}</p>
                  )}
                  <table className="w-full border-collapse text-left text-[12.5px]">
                    <thead className="sticky top-0 z-10 bg-muted shadow-[0_1px_0_#E2E8F0]">
                      <tr className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                        <th className="w-14 px-4 py-2.5">#</th>
                        <th className="px-4 py-2.5">Column</th>
                        <th className="px-4 py-2.5">Data Type</th>
                        <th className="px-4 py-2.5">Constraint</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-muted">
                      {filteredSchemaColumns.map((col, idx) => (
                        <tr
                          key={col.name}
                          className="transition-colors hover:bg-muted"
                        >
                          <td className="px-4 py-2 font-mono text-[11px] text-muted-foreground">
                            {idx + 1}
                          </td>
                          <td className="px-4 py-2 font-mono text-[12px] font-medium text-foreground">
                            {col.name}
                          </td>
                          <td className="px-4 py-2">
                            {col.datatype && col.datatype.toLowerCase() !== 'unknown' ? col.datatype : '—'}
                          </td>
                          <td className="px-4 py-2">
                            <div className="flex flex-wrap gap-1.5 text-[11px]">
                              {col.is_pk && <span className="rounded bg-primary/10 px-1.5 py-0.5 font-medium text-primary">PK</span>}
                              {Array.from(constraintsByColumn.get(col.name) ?? []).map(kind => (
                                <span key={kind} className="rounded bg-muted px-1.5 py-0.5 font-medium">{kind === 'FOREIGN KEY' ? 'FK' : kind}</span>
                              ))}
                              {col.nullable === false && <span className="rounded bg-muted px-1.5 py-0.5">NOT NULL</span>}
                              {col.default != null && <span title={String(col.default)} className="rounded bg-muted px-1.5 py-0.5">DEFAULT</span>}
                              {col.identity && <span className="rounded bg-muted px-1.5 py-0.5">{col.identity}</span>}
                              {col.generated && <span title={col.generated} className="rounded bg-muted px-1.5 py-0.5">GENERATED</span>}
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  <div className="space-y-3 p-4">
                    <h3 className="text-sm font-semibold">Table constraints</h3>
                    {schema?.constraints?.length ? (
                      <ul className="divide-y divide-muted text-xs">
                        {schema.constraints.map((constraint, index) => (
                          <li key={`${constraint.kind}-${constraint.name ?? index}`} className="space-y-1 py-2.5">
                            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                              <span className="font-semibold text-primary">{constraint.kind}</span>
                              {constraint.name && <span className="font-mono">{constraint.name}</span>}
                              {constraint.columns.length > 0 && <span className="text-muted-foreground">({constraint.columns.join(', ')})</span>}
                              {constraint.referenced_table && (
                                <span className="font-mono"> → {constraint.referenced_table} ({constraint.referenced_columns?.map(column => column ?? 'referenced key').join(', ')})</span>
                              )}
                            </div>
                            {constraint.definition && <code className="break-all text-muted-foreground">{constraint.definition}</code>}
                            <div className="flex flex-wrap gap-x-3 text-muted-foreground">
                              {constraint.on_update && <span>ON UPDATE {constraint.on_update}</span>}
                              {constraint.on_delete && <span>ON DELETE {constraint.on_delete}</span>}
                              {constraint.validated === false && <span>Unvalidated</span>}
                              {constraint.deferrable && <span>{constraint.initially_deferred ? 'Initially deferred' : 'Deferrable'}</span>}
                            </div>
                          </li>
                        ))}
                      </ul>
                    ) : <p className="text-xs text-muted-foreground">No declared table constraints were discovered.</p>}
                    {schema?.definition && <details className="text-xs">
                      <summary className="cursor-pointer font-medium">Table definition</summary>
                      <pre className="mt-2 overflow-auto rounded-md bg-muted p-3">{schema.definition}</pre>
                    </details>}
                  </div>
                </div>
              ) : (
                <>
                  {rows.length === 0 ? (
                    rowWarning ? (
                      <div className="m-6 rounded-xl border border-amber-200 bg-amber-50/90 p-5 text-amber-900 shadow-sm space-y-3">
                        <div className="flex items-start gap-3">
                          <AlertTriangle className="h-5 w-5 text-amber-600 shrink-0 mt-0.5" />
                          <div className="space-y-1">
                            <h4 className="text-[13.5px] font-semibold text-amber-900">
                              Row Level Security (RLS) Notice
                            </h4>
                            <p className="text-[12.5px] leading-relaxed text-amber-800">
                              {rowWarning}
                            </p>
                          </div>
                        </div>
                        <div className="flex items-center gap-2 pt-1 pl-8">
                          <Link
                            to="/connectors/$systemId/edit"
                            params={{ systemId }}
                            className="inline-flex items-center gap-1.5 rounded-lg bg-amber-600 px-3 py-1.5 text-[12px] font-medium text-white shadow-sm hover:bg-amber-700 transition"
                          >
                            <KeyRound className="h-3.5 w-3.5" />
                            Update to service_role Key
                          </Link>
                        </div>
                      </div>
                    ) : (
                      <div className="flex studio-connector-empty items-center justify-center p-8 text-center text-[13px] text-muted-foreground">
                        No records returned in this offset range.
                      </div>
                    )
                  ) : (
                    <div className="studio-connector-table-scroll">
                      <table className="w-full border-collapse text-left text-[12px]">
                        <thead className="sticky top-0 z-10 bg-muted shadow-[0_1px_0_#E2E8F0]">
                          <tr>
                            <th className="w-12 border-r border-muted px-3 py-2 font-mono text-[10.5px] font-medium text-muted-foreground">
                              #
                            </th>
                            {filteredRecordKeys.map((key) => (
                              <th key={key} scope="col" className="whitespace-nowrap border-r border-muted px-3.5 py-2 font-semibold text-foreground last:border-r-0">
                                {key}
                              </th>
                            ))}
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-muted">
                          {rows.map((row, idx) => (
                            <tr
                              key={idx}
                              onClick={() => setInspectedRow(row)}
                              title="Click row to inspect JSON document"
                              className="cursor-pointer transition-colors hover:bg-primary/[0.035]"
                            >
                              <td className="border-r border-muted px-3 py-1.5 font-mono text-[11px] text-muted-foreground">
                                {(rowOffset + idx + 1).toLocaleString()}
                              </td>
                              {filteredRecordKeys.map((key) => {
                                const val = row[key]
                                const isNull = val === null || val === undefined
                                const isBool = typeof val === 'boolean'
                                const isNum = typeof val === 'number'
                                const display = isNull
                                  ? 'null'
                                  : typeof val === 'object'
                                    ? JSON.stringify(val)
                                    : String(val)
                                return (
                                  <td
                                    key={key}
                                    className={`max-w-[260px] truncate whitespace-nowrap border-r border-muted px-3.5 py-1.5 font-mono text-[12px] last:border-r-0 ${
                                      isNull
                                        ? 'italic text-muted-foreground'
                                        : isBool
                                          ? 'text-primary'
                                          : isNum
                                            ? 'text-emerald-700'
                                            : 'text-foreground'
                                    }`}
                                  >
                                    {display}
                                  </td>
                                )
                              })}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}

                  <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border bg-muted px-4 py-2">
                    <div className="flex flex-wrap items-center gap-3 font-mono text-[11px] text-muted-foreground">
                      {rows.length === 0 ? (
                        <span>0 records</span>
                      ) : (
                        <span>
                          <strong className="font-semibold text-foreground">
                            {(rowOffset + 1).toLocaleString()}
                          </strong>
                          –
                          <strong className="font-semibold text-foreground">
                            {(rowOffset + rows.length).toLocaleString()}
                          </strong>
                          {rowTotal !== null && (
                            <>
                              {' '}
                              of{' '}
                              <strong className="font-semibold text-foreground">
                                {rowTotal.toLocaleString()}
                              </strong>
                            </>
                          )}
                        </span>
                      )}

                      <div className="flex items-center gap-1.5 border-l border-border pl-3">
                        <span>Page</span>
                        <input
                          type="text"
                          inputMode="numeric"
                          value={rowPageInput}
                          onChange={(e) => setRowPageInput(e.target.value)}
                          onBlur={commitRowPageJump}
                          onKeyDown={(e) =>
                            e.key === 'Enter' && commitRowPageJump()
                          }
                          aria-label="Records page number"
                          className="h-6 w-16 rounded border border-border bg-background px-1.5 text-center font-mono text-[11px] text-foreground outline-none focus:border-primary"
                        />
                        {rowTotalPages !== null && (
                          <span>of {rowTotalPages.toLocaleString()}</span>
                        )}
                      </div>
                    </div>

                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        disabled={!canRowPrev}
                        onClick={() => setRowOffset(0)}
                        title="First page"
                        className="inline-flex h-7 cursor-pointer items-center rounded-md border border-border bg-background px-2 text-foreground hover:bg-muted disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        <ChevronsLeft className="h-3.5 w-3.5" />
                      </button>

                      <button
                        type="button"
                        disabled={!canRowPrev}
                        onClick={() =>
                          setRowOffset((prev) => Math.max(0, prev - rowLimit))
                        }
                        className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-md border border-border bg-background px-2.5 text-[11.5px] font-medium text-foreground hover:bg-muted disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        <ChevronLeft className="h-3.5 w-3.5" />
                        Prev
                      </button>

                      <button
                        type="button"
                        disabled={!canRowNext}
                        onClick={() => setRowOffset((prev) => prev + rowLimit)}
                        className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-md border border-border bg-background px-2.5 text-[11.5px] font-medium text-foreground hover:bg-muted disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        Next
                        <ChevronRight className="h-3.5 w-3.5" />
                      </button>

                      {rowTotalPages !== null && (
                        <button
                          type="button"
                          disabled={!canRowNext}
                          onClick={() =>
                            setRowOffset(
                              Math.max(0, (rowTotalPages - 1) * rowLimit)
                            )
                          }
                          title="Last page"
                          className="inline-flex h-7 cursor-pointer items-center rounded-md border border-border bg-background px-2 text-foreground hover:bg-muted disabled:cursor-not-allowed disabled:opacity-40"
                        >
                          <ChevronsRight className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>
                  </div>
                </>
              )}
            </>
          )}
        </section>
      </div>

      )}

      {/* JSON Document Inspector Modal */}
      {inspectedRow && (
        <div
          onClick={() => setInspectedRow(null)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/35 p-4 backdrop-blur-[1px]"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-2xl rounded-xl border border-border bg-background shadow-2xl overflow-hidden"
          >
            <div className="flex items-center justify-between border-b border-border px-5 py-3">
              <div className="flex items-center gap-2">
                <span className="h-2 w-2 rounded-full bg-primary" />
                <span className="font-mono text-[13px] font-semibold text-foreground">
                  {selectedTable} · JSON Payload
                </span>
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={handleCopyJson}
                  className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-md border border-border bg-background px-2.5 text-[11.5px] font-medium text-foreground hover:bg-muted"
                >
                  {copiedJson ? (
                    <>
                      <Check className="h-3 w-3 text-emerald-600" />
                      Copied
                    </>
                  ) : (
                    <>
                      <Copy className="h-3 w-3" />
                      Copy JSON
                    </>
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => setInspectedRow(null)}
                  className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-muted"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>
            <pre className="max-h-[65vh] overflow-auto bg-muted p-5 font-mono text-[12px] leading-relaxed text-foreground">
              {JSON.stringify(inspectedRow, null, 2)}
            </pre>
          </div>
        </div>
      )}

      {/* Custom Delete Confirmation Popup */}
      <ConfirmDeleteModal
        open={showDeleteModal}
        title={`Delete "${system.name}"?`}
        description="This permanently removes the connector endpoint and its saved connection credentials. Active pipelines referencing this connector will fail."
        loading={deleting}
        onConfirm={confirmDelete}
        onClose={() => setShowDeleteModal(false)}
      />
    </div>
  )
}
