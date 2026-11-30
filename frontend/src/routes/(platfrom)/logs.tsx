import { useEffect, useState } from 'react'
import { createFileRoute } from '@tanstack/react-router'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import { WorkspaceLoading } from '@/components/WorkspaceLoading'
import { apiRequest } from '@/lib/api/client'

export const Route = createFileRoute('/(platfrom)/logs')({ component: LogsPage })

type Activity = { activity_id: string; action: string; timestamp: number; status: number }
const formatTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })

function LogsPage() {
  const [page, setPage] = useState(1)
  const [revision, setRevision] = useState(0)
  const [data, setData] = useState<{ items: Activity[]; has_more: boolean }>()
  const [error, setError] = useState('')

  useEffect(() => {
    const request = new AbortController()
    setData(undefined)
    setError('')
    apiRequest<{ items: Activity[]; has_more: boolean }>(`/logs?page=${page}`, {
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(8000)]),
    }).then(
      result => { if (!request.signal.aborted) setData(result) },
      failure => { if (!request.signal.aborted) setError(failure instanceof Error ? failure.message : 'Could not load logs.') },
    )
    return () => request.abort()
  }, [page, revision])

  return <section className="space-y-4 py-6">
    <div><h1 className="text-2xl font-semibold">Logs</h1>
      <p className="mt-1 text-sm text-muted-foreground">Review your recent workspace actions and their outcomes.</p></div>
    {error && <div className="flex flex-wrap items-center gap-2"><p role="alert" className="text-sm text-destructive">{error}</p>
      <button type="button" className="studio-utility" onClick={() => setRevision(value => value + 1)}>Retry</button></div>}
    {!data && !error && <WorkspaceLoading label="Loading logs…" />}
    {data && <div className="studio-dashboard-panel p-4">
      {!data.items.length && <p className="text-sm text-muted-foreground">No logs recorded on this page.</p>}
      <ul className="divide-y divide-border/60">
        {data.items.map(item => <li key={item.activity_id} className="flex flex-wrap items-center justify-between gap-3 py-3 text-sm">
          <div><strong className="font-medium">{item.action.replaceAll('_', ' ')}</strong>
            <p className="mt-1 text-xs text-muted-foreground">{formatTime.format(item.timestamp * 1000)}</p></div>
          <span className={item.status >= 400 ? 'text-destructive' : 'text-muted-foreground'}>
            {item.status >= 400 ? 'Failed' : 'Accepted'}
          </span>
        </li>)}
      </ul>
      <footer className="studio-project-pagination">
        <span>Page {page}</span>
        <button className="studio-utility" type="button" aria-label="Previous page" disabled={page === 1} onClick={() => setPage(value => value - 1)}><ChevronLeft size={16} /></button>
        <button className="studio-utility" type="button" aria-label="Next page" disabled={!data.has_more || page === 10000} onClick={() => setPage(value => value + 1)}><ChevronRight size={16} /></button>
      </footer>
    </div>}
  </section>
}
