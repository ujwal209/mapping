import { WorkspaceLoading } from '@/components/WorkspaceLoading'
import { useEffect, useState } from 'react'
import { createFileRoute, Link } from '@tanstack/react-router'
import { ArrowRight, Database, GitBranch, RefreshCw, Rocket, Workflow } from 'lucide-react'
import { useActiveProject } from '@/components/ActiveProjectContext'
import { projectsApi, type ProjectMigrationActivity } from '@/lib/api/projectsApi'

export const Route = createFileRoute('/(platfrom)/dashboard')({ component: WorkspaceDashboard })

type Overview = Awaited<ReturnType<typeof projectsApi.overview>>
type Result<T> = { data: T } | { error: string }

const states = {
  DRAFT: 'Draft', QUEUED: 'Queued', RUNNING: 'Running', LOADING: 'Writing',
  RECONCILING: 'Reconciling', AWAITING_LOAD_REVIEW: 'Awaiting approval', EXCEPTION_REVIEW: 'Needs review',
  PAUSED: 'Paused', FAILED: 'Failed', ABORTED: 'Stopped', REHEARSED: 'Rehearsed',
  COMPLETED: 'Completed', SIGNED_OFF: 'Signed off',
}
const number = new Intl.NumberFormat()
const date = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' })
const steps = [
  { to: '/connectors', label: 'Connect systems', description: 'Browse source and target schemas.', icon: Database },
  { to: '/ontology', label: 'Model the domain', description: 'Build an ontology for mapping context.', icon: GitBranch },
  { to: '/schema-mapping', label: 'Review schema mappings', description: 'Select tables and review column mappings and transformations.', icon: Workflow },
  { to: '/migrations', label: 'Run and validate', description: 'Review writes, quality checks, and exceptions.', icon: Rocket },
] as const

function WorkspaceDashboard() {
  const project = useActiveProject()
  const projectId = project?.project_id
  const [overview, setOverview] = useState<Result<Overview>>()
  const [activity, setActivity] = useState<Result<ProjectMigrationActivity>>()
  const [revision, setRevision] = useState(0)

  useEffect(() => {
    if (!projectId) return
    const request = new AbortController()
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(8000)])
    setOverview(undefined)
    setActivity(undefined)
    projectsApi.overview(projectId, signal).then(
      data => { if (!request.signal.aborted) setOverview({ data }) },
      () => { if (!request.signal.aborted) setOverview({ error: 'Could not load project metrics.' }) },
    )
    projectsApi.migrationActivity(projectId, signal).then(
      data => { if (!request.signal.aborted) setActivity({ data }) },
      () => { if (!request.signal.aborted) setActivity({ error: 'Could not load migration activity.' }) },
    )
    return () => request.abort()
  }, [projectId, revision])

  if (!project) return null

  const counts = overview && 'data' in overview ? overview.data : undefined
  const runs = activity && 'data' in activity ? activity.data : undefined
  const tally = runs?.states
  const total = tally ? Object.values(tally).reduce((sum, value) => sum + value, 0) : undefined
  const active = (tally?.QUEUED ?? 0) + (tally?.RUNNING ?? 0) + (tally?.LOADING ?? 0) + (tally?.RECONCILING ?? 0)
  const review = (tally?.AWAITING_LOAD_REVIEW ?? 0) + (tally?.EXCEPTION_REVIEW ?? 0)
  const failed = tally?.FAILED ?? 0
  const missingConnector = counts && (!counts.sources || !counts.targets)
  const search = { project_id: projectId }
  const metrics = [
    { label: 'Connectors', value: counts?.connectors, pending: !overview, icon: Database, note: counts && `${counts.sources} sources · ${counts.targets} targets` },
    { label: 'Ontologies', value: counts?.ontologies, pending: !overview, icon: GitBranch, note: 'Available for mapping context' },
    { label: 'Migration runs', value: total, pending: !activity, icon: Rocket, note: tally && `${active} active · ${review} awaiting review` },
  ]

  return <div className="studio-dashboard pb-8">
    <header className="studio-dashboard-hero">
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-blue-100">
          <Link to="/projects" className="hover:underline">Projects</Link><ArrowRight size={13} /><span>Overview</span>
        </div>
        <h1 className="mt-3 break-words text-3xl font-semibold tracking-tight sm:text-4xl">{project.name}</h1>
        {(project.description || project.domain) && <p className="mt-2 line-clamp-2 max-w-2xl text-sm text-blue-100 sm:text-base">{project.description || project.domain}</p>}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className="studio-dashboard-refresh" onClick={() => setRevision(value => value + 1)} aria-label="Refresh project overview"><RefreshCw size={16} /></button>
        {missingConnector ? <Link to="/connectors/new" className="studio-dashboard-cta">Add connector <ArrowRight size={15} /></Link>
          : counts && <Link to="/migrations/new" search={search} className="studio-dashboard-cta">New migration <ArrowRight size={15} /></Link>}
      </div>
    </header>

    {!overview && !activity ? <WorkspaceLoading label="Loading project metrics…" layout="summary" /> : <section aria-label="Project metrics" className="grid gap-3 sm:grid-cols-3">
      {metrics.map(({ label, value, pending, icon: Icon, note }) => <article className="studio-dashboard-panel p-4 sm:p-5" key={label}>
        <div className="flex items-center gap-3 text-sm text-muted-foreground"><span className="studio-project-tile"><Icon size={16} /></span>{label}</div>
        <div className="mt-3 text-3xl font-semibold tracking-tight tabular-nums" aria-busy={pending}>
          {pending ? <span className="block h-9 w-10 animate-pulse rounded bg-muted" aria-label="Loading" /> : value === undefined ? '—' : number.format(value)}
        </div>
        {note && <p className="mt-1 text-xs text-muted-foreground">{note}</p>}
      </article>)}
    </section>}
    {overview && 'error' in overview && <p role="alert" className="text-sm text-destructive">{overview.error}</p>}

    <div className="grid min-w-0 gap-4 xl:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)]">
      <section className="studio-dashboard-panel min-w-0 p-4 sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="font-semibold">Recent migrations</h2>
          <Link to="/migrations" search={search} className="text-sm font-medium text-primary hover:underline">All runs</Link>
        </div>
        {tally && (review > 0 || failed > 0) && <p className="mt-3 rounded-md bg-muted px-3 py-2 text-sm text-foreground">
          {[review ? `${review} awaiting review` : '', failed ? `${failed} failed` : ''].filter(Boolean).join(' · ')}
        </p>}
        {activity && 'error' in activity && <p role="alert" className="mt-4 text-sm text-destructive">{activity.error}</p>}
        {!activity && <WorkspaceLoading label="Loading migration activity…" embedded />}
        {runs && !runs.recent.length && <div className="mt-4 flex items-start gap-3 rounded-md bg-muted p-4 text-sm">
          <Rocket size={18} className="mt-0.5 shrink-0 text-primary" />
          <div><strong>No migrations yet</strong><p className="mt-1 text-muted-foreground">Approve a schema mapping before creating the first run.</p>
            <Link className="mt-2 inline-block font-medium text-primary hover:underline" to="/schema-mapping" search={search}>Open schema mappings</Link></div>
        </div>}
        <ul className="mt-2 divide-y divide-border/50">
          {runs?.recent.map(run => <li key={run.run_id}>
            <Link to="/migrations/$id" params={{ id: run.run_id }} search={search}
              className="flex flex-wrap items-center justify-between gap-2 py-3 hover:text-primary">
              <div className="min-w-0 flex-1">
                <strong className="block truncate text-sm">{run.name || run.run_id}</strong>
                <p className="mt-1 text-xs text-muted-foreground">
                  {run.created_at ? `${date.format(new Date(run.created_at * 1000))} · ` : ''}
                  {number.format(run.rows_loaded ?? 0)} rows written{run.rows_failed ? ` · ${number.format(run.rows_failed)} failed` : ''}
                </p>
              </div>
              <span className={`rounded-md bg-muted px-2 py-1 text-xs ${run.state === 'FAILED' ? 'text-destructive' : 'text-muted-foreground'}`}>{states[run.state] || run.state}</span>
              <ArrowRight size={15} className="shrink-0" />
            </Link>
          </li>)}
        </ul>
      </section>

      <section className="studio-dashboard-panel p-4 sm:p-5">
        <h2 className="font-semibold">Migration workflow</h2>
        <ul className="mt-2 divide-y divide-border/50">
          {steps.map(({ to, label, description, icon: Icon }) => <li key={to}>
            <Link to={to} className="flex items-center gap-3 py-3 hover:text-primary">
              <span className="studio-project-tile"><Icon size={16} /></span>
              <span className="min-w-0 flex-1"><strong className="block text-sm">{label}</strong><span className="text-xs text-muted-foreground">{description}</span></span>
              <ArrowRight size={15} className="shrink-0" />
            </Link>
          </li>)}
        </ul>
      </section>
    </div>
  </div>
}
