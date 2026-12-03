import { Activity, ArrowRight, Check, Clock3, LoaderCircle, TriangleAlert } from 'lucide-react'
import type { MigrationRun, MigrationTableStatus } from '@/lib/migrations-api'

const count = (value: number) => value.toLocaleString()
const words = (value: string) => value.toLowerCase().replaceAll('_', ' ')

export function MigrationTableCounters({ table }: { table: MigrationTableStatus }) {
  const counters = [
    ['Read', table.rows_extracted],
    ['Transformed', table.rows_transformed],
    ['Checked', table.rows_validated],
    ['Written', table.rows_loaded],
    ['Failed', table.rows_failed],
  ] as const
  return (
    <dl className="grid grid-cols-2 gap-2 sm:grid-cols-5">
      {counters.map(([label, value]) => (
        <div key={label} className="rounded-md bg-muted/50 px-2.5 py-2">
          <dt className="text-xs text-muted-foreground">{label}</dt>
          <dd className={`text-sm font-semibold tabular-nums ${label === 'Failed' && value ? 'text-destructive' : ''}`}>{count(value)}</dd>
        </div>
      ))}
    </dl>
  )
}

export function MigrationExecution({ run, stale }: { run: MigrationRun; stale: boolean }) {
  const running = ['RUNNING', 'LOADING', 'QUEUED', 'RECONCILING'].includes(run.state)
  const staged = run.table_statuses.filter(table => table.rows_transformed > 0).length
  const gatesPassed = run.preflight_gates.filter(gate => gate.status === 'PASSED').length
  const gatesFailed = run.preflight_gates.filter(gate => gate.status === 'FAILED').length
  const events = [...(run.log_entries ?? [])].reverse()
  const latest = events.find(event => event.table)
  const reconcileTable = run.phase === 'RECONCILE' ? latest?.table : undefined
  const table = run.table_statuses.find(item =>
    reconcileTable ? item.target_table === reconcileTable : ['EXTRACTING', 'TRANSFORMING', 'LOADING'].includes(item.state),
  )
  const stageActive = ['EXTRACT', 'TRANSFORM', 'VALIDATE'].includes(run.phase)
  const stageFinished = ['AWAITING_LOAD_REVIEW', 'LOAD', 'RECONCILE', 'DONE'].includes(run.phase)
  const final = ['COMPLETED', 'SIGNED_OFF', 'REHEARSED', 'EXCEPTION_REVIEW'].includes(run.state)
  const steps = [
    { title: 'Preflight', summary: run.preflight_gates.length ? `${gatesPassed}/${run.preflight_gates.length} checks passed${gatesFailed ? ` · ${gatesFailed} failed` : ''}` : 'Connection, schema, and mapping checks', current: run.phase === 'PREFLIGHT', done: run.phase !== 'PREFLIGHT' },
    { title: 'Read, transform, and validate', summary: run.rows_extracted ? `${count(run.rows_extracted)} read · ${count(run.rows_transformed)} transformed · ${count(run.rows_validated)} checked across ${staged} tables` : 'Read source batches and check mapped rows', current: stageActive, done: stageFinished },
    { title: 'Load review', summary: run.state === 'AWAITING_LOAD_REVIEW' ? 'Waiting for a reviewer before destination writes' : run.load_started_at ? 'Destination loading was allowed' : run.state === 'REHEARSED' ? 'Rehearsal completed without writes' : 'Checks whether approval is needed', current: run.state === 'AWAITING_LOAD_REVIEW', done: Boolean(run.load_started_at) },
    { title: 'Write to destination', summary: run.load_started_at ? `${count(run.rows_loaded)} written · ${count(run.rows_failed)} failed · ${run.tables_completed}/${run.tables_total} tables completed` : 'Load tables in dependency order', current: run.phase === 'LOAD', done: run.phase === 'RECONCILE' || (run.phase === 'DONE' && Boolean(run.load_started_at)) },
    { title: 'Reconcile and finish', summary: reconcileTable ? `Comparing staged and destination rows for ${reconcileTable}` : final ? words(run.state) : 'Compare staged data with the destination', current: run.phase === 'RECONCILE', done: final },
  ]
  return (
    <div className="grid gap-4 xl:grid-cols-[minmax(0,1.12fr)_minmax(0,1fr)]">
      <section aria-label="Execution stages" className="rounded-xl bg-card p-4 shadow-sm">
        <h3 className="mb-3 text-sm font-semibold">Execution progress</h3>
        <ol className="space-y-2">
          {steps.map(step => (
            <li key={step.title} aria-current={step.current ? 'step' : undefined}
              className={`flex items-start gap-3 rounded-lg p-2.5 ${step.current ? 'bg-primary/10' : 'bg-muted/30'}`}>
              <span className={`mt-0.5 ${step.current ? 'text-primary' : 'text-muted-foreground'}`}>
                {step.current && (run.state === 'FAILED' || run.state === 'ABORTED') ? <TriangleAlert size={15} className="text-destructive" />
                  : step.current && running ? <LoaderCircle size={15} className="animate-spin" />
                  : step.done ? <Check size={15} /> : <Clock3 size={15} />}
              </span>
              <div className="min-w-0">
                <p className="text-sm font-medium">{step.title}</p>
                <p className="break-words text-xs text-muted-foreground">{step.summary}</p>
              </div>
            </li>
          ))}
        </ol>
      </section>
      <section aria-label="Recent migration activity" className="min-w-0 rounded-xl bg-card p-4 shadow-sm">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h3 className="flex items-center gap-2 text-sm font-semibold"><Activity size={15} className="text-primary" /> Recent activity</h3>
          <span className={`text-xs ${stale ? 'text-destructive' : 'text-muted-foreground'}`}>{stale ? 'Updates delayed' : running ? 'Updates automatically' : words(run.state)}</span>
        </div>
        {(running || run.state === 'PAUSED') && table && <div className="mb-3 space-y-2 rounded-lg bg-primary/5 p-3">
          <p className="flex flex-wrap items-center gap-1.5 break-all font-mono text-xs font-semibold">{table.source_table}<ArrowRight size={13} />{table.target_table}</p>
          <MigrationTableCounters table={table} />
        </div>}
        <ol className="max-h-72 divide-y divide-muted overflow-auto">
          {events.map(event => <li key={event.log_id} className="py-2">
            <div className="flex flex-wrap items-baseline gap-x-2 text-xs text-muted-foreground">
              <time dateTime={new Date(event.timestamp * 1000).toISOString()} className="tabular-nums">
                {new Date(event.timestamp * 1000).toLocaleTimeString()}
              </time>
              <span className="capitalize">{words(event.phase)}</span>
              {event.table && <span className="break-all font-mono font-semibold text-primary">{event.table}</span>}
              {event.level !== 'INFO' && <span className={event.level === 'ERROR' ? 'text-destructive' : 'font-medium'}>{event.level}</span>}
            </div>
            <p className="mt-0.5 break-words text-sm">{event.message}</p>
          </li>)}
        </ol>
        {!events.length && <p className="text-sm text-muted-foreground">{run.state === 'DRAFT' ? 'Activity appears when the migration starts.' : 'No recent activity has been recorded for this run.'}</p>}
      </section>
    </div>
  )
}
