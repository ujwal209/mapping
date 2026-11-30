import { useEffect, useState } from 'react'
import { createFileRoute } from '@tanstack/react-router'
import { ChevronLeft, ChevronRight, RefreshCw } from 'lucide-react'
import { useActiveProject } from '@/components/ActiveProjectContext'
import { CustomSelect } from '@/components/CustomSelect'
import { WorkspaceLoading } from '@/components/WorkspaceLoading'
import { auditApi } from '@/lib/api/auditApi'

export const Route = createFileRoute('/(platfrom)/audit')({ component: AuditPage })

const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium' })
type AuditPageData = Awaited<ReturnType<typeof auditApi.page>>

function AuditPage() {
  const project = useActiveProject()
  const [projectOnly, setProjectOnly] = useState(false)
  const [method, setMethod] = useState('')
  const [outcome, setOutcome] = useState('')
  const [correlation, setCorrelation] = useState('')
  const [correlationInput, setCorrelationInput] = useState('')
  const [page, setPage] = useState(1)
  const [revision, setRevision] = useState(0)
  const [data, setData] = useState<AuditPageData>()
  const [error, setError] = useState('')

  useEffect(() => {
    const request = new AbortController()
    setData(undefined)
    setError('')
    const params = new URLSearchParams({ page: String(page), size: '25' })
    if (projectOnly && project?.project_id) params.set('project_id', project.project_id)
    if (method) params.set('method', method)
    if (outcome) params.set('outcome', outcome)
    if (correlation) params.set('correlation_id', correlation)
    auditApi.page(params, AbortSignal.any([request.signal, AbortSignal.timeout(8000)])).then(
      result => { if (!request.signal.aborted) setData(result) },
      failure => { if (!request.signal.aborted) setError(failure instanceof Error ? failure.message : 'Could not load audit activity.') },
    )
    return () => request.abort()
  }, [project?.project_id, projectOnly, method, outcome, correlation, page, revision])

  return <section className="space-y-4 py-6">
    <header className="flex flex-wrap items-center justify-between gap-3">
      <div><h1 className="text-2xl font-semibold tracking-tight">Audit log</h1>
        <p className="mt-1 text-sm text-muted-foreground">Review recorded requests and background events you have access to.</p></div>
      <button type="button" className="studio-utility inline-flex items-center gap-2"
        onClick={() => { setPage(1); setRevision(value => value + 1) }}><RefreshCw size={14} /> Refresh</button>
    </header>
    <div className="studio-dashboard-panel space-y-3 p-4">
      <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-[1fr_1fr_1fr_1.6fr]">
        <CustomSelect label="Audit scope" value={projectOnly ? 'project' : 'all'} onChange={value => { setProjectOnly(value === 'project'); setPage(1) }}
          options={[{ value: 'all', label: 'All visible activity' }, ...(project ? [{ value: 'project', label: project.name }] : [])]} />
        <CustomSelect label="Request method" value={method || 'all'} onChange={value => { setMethod(value === 'all' ? '' : value); setPage(1) }}
          options={[{ value: 'all', label: 'All methods' }, 'GET', 'POST', 'PUT', 'PATCH', 'DELETE']} />
        <CustomSelect label="Request outcome" value={outcome || 'all'} onChange={value => { setOutcome(value === 'all' ? '' : value); setPage(1) }}
          options={[{ value: 'all', label: 'All outcomes' }, { value: 'successful', label: 'Successful requests' }, { value: 'failed', label: 'Failed requests' }]} />
        <form className="flex min-w-0 gap-2" onSubmit={event => { event.preventDefault(); setCorrelation(correlationInput.trim()); setPage(1) }}>
          <input aria-label="Correlation ID" placeholder="Correlation ID" value={correlationInput} maxLength={128}
            onChange={event => setCorrelationInput(event.target.value)} className="min-w-0 flex-1 rounded-md bg-muted px-3 text-sm" />
          <button className="studio-utility" type="submit">Filter</button>
        </form>
      </div>
      {error && <p className="text-sm text-destructive" role="alert">{error}</p>}
      {!data && !error && <WorkspaceLoading label="Loading audit log…" />}
      {data && <>
        <div className="overflow-auto">
          <table className="w-full min-w-[46rem] text-left text-sm">
            <thead className="text-xs text-muted-foreground"><tr>{['Time', 'Action', 'Actor', 'Outcome', 'Details'].map(label => <th key={label} className="px-2 py-2 font-medium" scope="col">{label}</th>)}</tr></thead>
            <tbody className="divide-y divide-border/60">
              {!data.items.length && <tr><td colSpan={5} className="px-2 py-5 text-muted-foreground">No audit records match this view.</td></tr>}
              {data.items.map(event => <tr key={event.event_id}>
                <td className="whitespace-nowrap px-2 py-3 text-xs text-muted-foreground">{dateTime.format(event.timestamp * 1000)}</td>
                <td className="px-2 py-3"><span className="font-medium">{event.action.replaceAll('_', ' ')}</span><span className="mt-1 block break-all text-xs text-muted-foreground">{event.object_ref}</span></td>
                <td className="px-2 py-3 text-xs">{event.actor}</td>
                <td className={`px-2 py-3 text-xs ${event.metadata.status && event.metadata.status >= 400 ? 'text-destructive' : ''}`}>
                  {event.metadata.status ? `${event.metadata.status}${event.metadata.streaming ? ' · Stream opened' : ''}` : event.metadata.state?.replaceAll('_', ' ') || 'Recorded'}
                </td>
                <td className="px-2 py-3">
                  <details className="text-xs">
                    <summary className="cursor-pointer text-primary">View</summary>
                    <dl className="mt-2 space-y-1 break-all text-muted-foreground">
                      {event.correlation_id && <div>Correlation ID <dd>{event.correlation_id}</dd></div>}
                      {event.metadata.project_id && <div>Project <dd>{event.metadata.project_id}</dd></div>}
                      {event.metadata.phase && <div>Phase <dd>{event.metadata.phase}</dd></div>}
                      {Object.entries(event.metadata.resources ?? {}).filter(([key]) => key !== 'project_id').map(([key, value]) =>
                        <div key={key}><dt>{key.replaceAll('_', ' ')}</dt><dd>{value}</dd></div>)}
                    </dl>
                  </details>
                </td>
              </tr>)}
            </tbody>
          </table>
        </div>
        <footer className="studio-project-pagination">
          <span>Page {page}</span>
          <button type="button" className="studio-utility" aria-label="Previous page" disabled={page === 1} onClick={() => setPage(value => value - 1)}><ChevronLeft size={16} /></button>
          <button type="button" className="studio-utility" aria-label="Next page" disabled={!data.has_more || page === 10000} onClick={() => setPage(value => value + 1)}><ChevronRight size={16} /></button>
        </footer>
      </>}
    </div>
  </section>
}
