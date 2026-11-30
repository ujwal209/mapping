import { createFileRoute, Link } from '@tanstack/react-router'
import { useEffect, useState } from 'react'
import { CustomSelect } from '@/components/CustomSelect'
import { ListPagination, useListPage } from '@/components/ListPagination'
import { WorkspaceLoading } from '@/components/WorkspaceLoading'
import { resolveProjectId } from '@/lib/api-config'
import { migrationsApi, type MigrationRun, type MigrationValidationError } from '@/lib/migrations-api'

export const Route = createFileRoute('/(platfrom)/migrations/validation-errors')({
  validateSearch: (search: Record<string, unknown>): { project_id?: string; run_id?: string } => ({
    project_id: typeof search.project_id === 'string' ? search.project_id : undefined,
    run_id: typeof search.run_id === 'string' ? search.run_id : undefined,
  }),
  component: ValidationErrorsPage,
})

function ValidationErrorsPage() {
  const search = Route.useSearch()
  const navigate = Route.useNavigate()
  const project = resolveProjectId(search.project_id)
  const [runs, setRuns] = useState<MigrationRun[]>()
  const [issues, setIssues] = useState<MigrationValidationError[]>()
  const [runError, setRunError] = useState('')
  const [issueError, setIssueError] = useState('')
  const [query, setQuery] = useState('')
  const selected = runs?.find(run => run.run_id === search.run_id)?.run_id ?? ''
  const page = useListPage((issues ?? []).filter(issue => `${issue.table ?? ''} ${issue.rule} ${issue.severity}`.toLowerCase().includes(query.trim().toLowerCase())), `${selected}:${query}`)

  useEffect(() => {
    if (!project) return
    let active = true
    setRuns(undefined)
    setRunError('')
    migrationsApi.list(project).then(
      data => { if (active) setRuns(data) },
      error => { if (active) setRunError(error.message) },
    )
    return () => { active = false }
  }, [project])

  useEffect(() => {
    setIssues(undefined)
    setIssueError('')
    if (!selected) return
    let active = true
    migrationsApi.validationErrors(selected).then(
      data => { if (active) setIssues(data) },
      error => { if (active) setIssueError(error.message) },
    )
    return () => { active = false }
  }, [selected])

  return <section className="mx-auto max-w-5xl space-y-4 p-4 sm:p-6">
    <header className="flex flex-wrap items-center justify-between gap-3">
      <div><h1 className="text-2xl font-semibold">Validation Errors</h1><p className="text-sm text-muted-foreground">Review failed checks by migration run, table, and rule.</p></div>
      {selected && <Link to="/migrations/$id" params={{ id: selected }} search={{ project_id: project }} className="studio-utility">Open migration run</Link>}
    </header>
    {runError && <p role="alert" className="text-destructive">{runError}</p>}
    {!runs && !runError && <WorkspaceLoading label="Loading migration runs…" />}
    {runs && <div className="grid gap-3 sm:grid-cols-2">
      <CustomSelect label="Migration run" placeholder="Select a migration run" value={selected}
        options={runs.map(run => ({ value: run.run_id, label: run.name || run.run_id }))}
        onChange={run => void navigate({ search: { project_id: project, run_id: run } })} />
      <input value={query} aria-label="Filter validation errors" onChange={event => setQuery(event.target.value)} placeholder="Filter by table, rule, or severity" className="rounded-md bg-card px-3 py-2 text-sm shadow-sm" />
    </div>}
    {runs && !selected && <p className="text-sm text-muted-foreground">{runs.length ? 'Select a migration run to see its validation errors.' : 'This project has no migration runs yet.'}</p>}
    {issueError && <p role="alert" className="text-destructive">{issueError}</p>}
    {selected && !issues && !issueError && <WorkspaceLoading label="Loading validation errors…" />}
    {issues && <div className="rounded-lg bg-card p-4 shadow-sm">
      {!page.total && <p className="text-sm text-muted-foreground">{query.trim() ? 'No validation errors match this filter.' : 'No failed validation checks recorded for this run.'}</p>}
      <ul className="divide-y divide-border">
        {page.items.map(issue => <li key={issue.id} className="space-y-2 py-3 text-sm">
          <div className="flex flex-wrap justify-between gap-2"><strong>{issue.table || 'Run'} · {issue.rule}</strong><span className="text-destructive">{issue.severity} · {issue.failed.toLocaleString()} of {issue.checked.toLocaleString()} failed</span></div>
          {!!issue.fields.length && <p className="break-words text-xs text-muted-foreground">Fields · {issue.fields.join(', ')}</p>}
          {!!issue.samples.length && <ul className="space-y-1 text-xs text-muted-foreground">
            {issue.samples.map((sample, index) => <li key={index}>{sample.reason || 'Check failed'}{sample.fields.length ? ` · ${sample.fields.join(', ')}` : ''}</li>)}
          </ul>}
        </li>)}
      </ul>
      <ListPagination page={page} />
    </div>}
  </section>
}
