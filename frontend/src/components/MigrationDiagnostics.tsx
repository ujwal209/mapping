import { Link } from '@tanstack/react-router'
import { useEffect, useState } from 'react'
import { ArrowLeft, LoaderCircle, RefreshCw, Sparkles } from 'lucide-react'
import { CustomSelect } from '@/components/CustomSelect'
import { ListPagination, useListPage } from '@/components/ListPagination'
import { MigrationLogs } from '@/components/MigrationLogs'
import { MigrationRunNav } from '@/components/MigrationRunNav'
import { WorkspaceLoading } from '@/components/WorkspaceLoading'
import { migrationsApi, type MigrationRun, type MigrationErrorExplanation } from '@/lib/migrations-api'

const ongoing = new Set(['QUEUED', 'RUNNING', 'LOADING', 'RECONCILING'])
const timeFormat = new Intl.DateTimeFormat(undefined, { timeStyle: 'medium' })

export function MigrationDiagnostics({ runId, projectId, section }: {
  runId: string
  projectId: string
  section: 'errors' | 'logs'
}) {
  const [run, setRun] = useState<MigrationRun>()
  const [error, setError] = useState('')
  const [refresh, setRefresh] = useState(0)

  useEffect(() => {
    let current = true
    let interval: number | undefined
    async function load() {
      try {
        const result = await migrationsApi.get(runId)
        if (!current) return
        setRun(result)
        setError('')
        if (ongoing.has(result.state)) interval = window.setTimeout(() => void load(), 6000)
      } catch (error) {
        if (current) setError(error instanceof Error ? error.message : 'Could not load the run.')
      }
    }
    void load()
    return () => { current = false; window.clearTimeout(interval) }
  }, [runId, refresh])

  const project = run?.project_id ?? projectId
  return <section className="w-full min-w-0 space-y-5 p-4 sm:p-6">
    <header className="space-y-3">
      <Link to="/migrations/$id" params={{ id: runId }} search={{ project_id: project }}
        className="inline-flex items-center gap-2 text-sm text-muted-foreground hover:text-foreground">
        <ArrowLeft size={16} /> {run?.name || 'Migration overview'}
      </Link>
      <h1 className="text-2xl font-semibold tracking-tight">{section === 'errors' ? 'Migration errors' : 'Migration logs'}</h1>
      <MigrationRunNav runId={runId} projectId={project} section={section} errors={run?.error_records?.length} />
    </header>
    {error && <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-destructive">
      <span>{error}</span><button className="studio-utility" type="button" onClick={() => setRefresh(value => value + 1)}>Retry</button>
    </div>}
    {!run && !error && <WorkspaceLoading label="Loading migration run…" />}
    {run && (section === 'logs'
      ? <MigrationLogs runId={runId} live={ongoing.has(run.state)} />
      : <MigrationErrors run={run} refresh={() => setRefresh(value => value + 1)} />)}
  </section>
}

function MigrationErrors({ run, refresh }: { run: MigrationRun; refresh: () => void }) {
  const [query, setQuery] = useState('')
  const [category, setCategory] = useState('')
  const records = run.error_records ?? []
  const categories = [...new Set(records.map(record => record.error_category).filter(Boolean))].sort()
  const normalized = query.trim().toLowerCase()
  const page = useListPage(records.filter(record =>
    (!category || record.error_category === category) &&
    [record.target_table, record.table_name, record.error_message].some(value => value?.toLowerCase().includes(normalized)),
  ), JSON.stringify([run.run_id, category, normalized]))

  const [explanations, setExplanations] = useState<Record<string, {
    loading?: boolean
    result?: MigrationErrorExplanation
    error?: string
  }>>({})

  async function explain(key: string, errorId?: string) {
    setExplanations(current => ({ ...current, [key]: { loading: true } }))
    try {
      const result = await migrationsApi.explainError(run.run_id, errorId)
      setExplanations(current => ({ ...current, [key]: { result } }))
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Could not explain this error.'
      setExplanations(current => ({ ...current, [key]: { error: message } }))
    }
  }

  function explanation(key: string, errorId?: string) {
    const entry = explanations[key]
    if (entry?.result) return <div className="space-y-1 rounded-md bg-primary/5 p-3 text-sm" aria-live="polite">
      <p className="flex items-center gap-2 text-xs font-semibold text-primary"><Sparkles size={14} />
        {entry.result.source === 'ai' ? 'AI explanation' : 'Database explanation'}
      </p>
      <p className="break-words">{entry.result.summary}</p>
      <p className="break-words text-muted-foreground"><strong>What to check</strong> · {entry.result.next_step}</p>
    </div>

    return <div className="space-y-1">
      <button type="button" className="studio-utility inline-flex items-center gap-2"
        disabled={entry?.loading} onClick={() => void explain(key, errorId)}>
        {entry?.loading ? <LoaderCircle size={14} className="animate-spin" /> : <Sparkles size={14} />}
        {entry?.loading ? 'Explaining…' : entry?.error ? 'Retry explanation' : 'Explain with AI'}
      </button>
      {entry?.error && <p role="alert" className="text-sm text-destructive">{entry.error}</p>}
    </div>
  }

  return <section className="space-y-4">
    {run.error && <div className="space-y-3 rounded-lg bg-destructive/10 p-4">
      <p role="alert" className="break-words text-sm text-destructive">{run.error}</p>
      {explanation(`run:${run.error}`)}
    </div>}
    <div className="space-y-3 rounded-lg bg-card p-4 shadow-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-muted-foreground">{records.length.toLocaleString()} captured diagnostics · {(run.rows_failed ?? 0).toLocaleString()} failed rows</p>
        <div className="flex flex-wrap gap-2">
          <Link to="/migrations/validation-errors" search={{ project_id: run.project_id, run_id: run.run_id }} className="studio-utility">Validation errors</Link>
          <button type="button" className="studio-utility" onClick={refresh}><RefreshCw size={14} /> Refresh</button>
        </div>
      </div>
      <div className="grid gap-2 sm:grid-cols-[1fr_14rem]">
        <input aria-label="Search errors" value={query} onChange={event => setQuery(event.target.value)}
          placeholder="Search by table or message" className="min-h-10 rounded-md bg-background px-3 text-sm shadow-sm focus-visible:ring-2 focus-visible:ring-primary" />
        <CustomSelect label="Error category" value={category || 'all'} onChange={value => setCategory(value === 'all' ? '' : value)}
          options={[{ value: 'all', label: 'All categories' }, ...categories.map(value => ({ value, label: value.replaceAll('_', ' ') }))]} />
      </div>
      {!page.total && <p className="py-4 text-sm text-muted-foreground">{records.length ? 'No diagnostics match these filters.' : 'No error records captured for this run.'}</p>}
      <ul className="divide-y divide-border/50">
        {page.items.map(record => <li key={record.error_id} className="space-y-2 py-4">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
            <strong className="text-sm">{record.target_table || record.table_name || 'Migration run'}</strong>
            <span className="text-destructive">{record.error_category?.replaceAll('_', ' ')}</span>
            {record.row_index != null && <span className="text-muted-foreground">Row {record.row_index}</span>}
            {record.timestamp > 0 && <span className="text-muted-foreground">{timeFormat.format(record.timestamp * 1000)}</span>}
          </div>
          <p className="break-words text-sm">{record.error_message}</p>
          {explanation(record.error_id, record.error_id)}
          {record.raw_payload && <details className="text-xs">
            <summary className="w-fit cursor-pointer text-primary">Inspect raw record</summary>
            <pre className="mt-2 max-h-60 overflow-auto rounded-md bg-muted p-3">{JSON.stringify(record.raw_payload, null, 2)}</pre>
          </details>}
        </li>)}
      </ul>
      <ListPagination page={page} />
    </div>
  </section>
}
