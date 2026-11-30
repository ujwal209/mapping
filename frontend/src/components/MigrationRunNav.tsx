import { Link } from '@tanstack/react-router'
import { AlertCircle, ClipboardCheck, LayoutDashboard, ScrollText, ShieldCheck, Table2 } from 'lucide-react'

export type MigrationSection = 'overview' | 'tables' | 'quality' | 'gates' | 'errors' | 'logs'

export function MigrationRunNav({ runId, projectId, section, errors }: {
  runId: string
  projectId: string
  section: MigrationSection
  errors?: number
}) {
  const params = { id: runId }
  const search = { project_id: projectId }
  const linkClass = (item: MigrationSection) => `inline-flex min-h-9 items-center gap-2 rounded-md px-3 py-2 text-sm font-medium ${section === item
    ? 'bg-primary/10 text-primary'
    : 'text-muted-foreground hover:bg-muted hover:text-foreground'}`

  return <nav aria-label="Migration run" className="flex flex-wrap gap-1">
    {([
      ['overview', 'Overview', LayoutDashboard], ['tables', 'Tables', Table2],
      ['quality', 'Quality checks', ClipboardCheck], ['gates', 'Preflight', ShieldCheck],
    ] as const).map(([id, label, Icon]) => <Link key={id} to="/migrations/$id" params={params}
      search={{ ...search, view: id === 'overview' ? undefined : id }}
      aria-current={section === id ? 'page' : undefined} className={linkClass(id)}>
      <Icon size={16} /> {label}
    </Link>)}
    <Link to="/migrations/$id/errors" params={params} search={search}
      aria-current={section === 'errors' ? 'page' : undefined} className={linkClass('errors')}>
      <AlertCircle size={16} /> Errors {!!errors && <span className="tabular-nums">{errors}</span>}
    </Link>
    <Link to="/migrations/$id/logs" params={params} search={search}
      aria-current={section === 'logs' ? 'page' : undefined} className={linkClass('logs')}>
      <ScrollText size={16} /> Logs
    </Link>
  </nav>
}
