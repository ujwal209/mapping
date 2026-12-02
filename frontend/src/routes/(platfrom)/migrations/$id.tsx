import { useCallback, useEffect, useRef, useState } from 'react';
import { createFileRoute, Link, redirect, useNavigate } from '@tanstack/react-router';
import {
  ArrowLeft,
  ArrowRight,
  Play,
  Pause,
  RotateCcw,
  RefreshCw,
  CheckCircle2,
  AlertTriangle,
  Clock,
  Database,
  LoaderCircle,
  FileEdit,
  ShieldAlert,
  ShieldCheck,
  AlertCircle,
  Check,
} from 'lucide-react';
import { toast } from 'sonner';
import { WorkspaceLoading } from '@/components/WorkspaceLoading';
import { ListPagination, useListPage } from '@/components/ListPagination';
import { MigrationRunNav } from '@/components/MigrationRunNav';
import { resolveProjectId } from '../../../lib/api-config';
import {
  migrationsApi,
  type MigrationRun,
  type ReviewContext,
  type MigrationQuality,
} from '../../../lib/migrations-api';

export const Route = createFileRoute('/(platfrom)/migrations/$id')({
  validateSearch: (search: Record<string, unknown>): { project_id?: string; view?: 'logs' | 'tables' | 'gates' | 'quality' } => ({
    view: search.view === 'logs' || search.view === 'tables' || search.view === 'quality' || search.view === 'gates'
      ? search.view : undefined,
    project_id:
      typeof search.project_id === 'string' && search.project_id.trim()
        ? search.project_id.trim()
        : undefined,
  }),
  beforeLoad: ({ params, search }) => {
    if (search.view === 'logs') {
      throw redirect({ to: '/migrations/$id/logs', params, search: { project_id: search.project_id }, replace: true });
    }
  },
  component: MigrationDetailPage,
});

const FONT_STACK =
  "'Google Sans', system-ui, -apple-system, BlinkMacSystemFont, sans-serif";

function fmtNum(v: number | undefined | null): string {
  if (v === null || v === undefined || isNaN(Number(v))) return '0';
  return Number(v).toLocaleString();
}

function fmtDate(v: any): string {
  if (!v) return '—';
  try {
    const d = typeof v === 'number' ? new Date(v > 1e11 ? v : v * 1000) : new Date(v);
    if (isNaN(d.getTime())) return String(v);
    return d.toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return '—';
  }
}

const migrationPhases = [
  ['PREFLIGHT', 'Preflight'], ['EXTRACT', 'Extract'], ['TRANSFORM', 'Transform'], ['VALIDATE', 'Validate'],
  ['AWAITING_LOAD_REVIEW', 'Review'], ['LOAD', 'Load'], ['RECONCILE', 'Reconcile'], ['DONE', 'Sign-off'],
] as const;

function MigrationDetailPage() {
  const { id: runId } = Route.useParams();
  const search = Route.useSearch();
  const navigate = useNavigate();
  const projectId = resolveProjectId(search.project_id ?? null);

  const [run, setRun] = useState<MigrationRun | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Review Context (Gate A)
  const [reviewContext, setReviewContext] = useState<ReviewContext | null>(null);
  const [reviewerName, setReviewerName] = useState('Data Operations');
  const [actingGate, setActingGate] = useState(false);

  const section = search.view === 'logs' ? 'overview' : search.view ?? 'overview';
  const [quality, setQuality] = useState<MigrationQuality | null>(null);
  const [qualityError, setQualityError] = useState('');

  const exportEvidence = async () => {
    try {
      const data = await migrationsApi.evidence(runId);
      const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = `migration-evidence-${runId}.json`;
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Could not export evidence');
    }
  };

  useEffect(() => {
    if (section !== 'quality') return;
    let active = true;
    setQuality(null);
    setQualityError('');
    migrationsApi.quality(runId).then(
      (data) => { if (active) setQuality(data); },
      (error: Error) => { if (active) setQualityError(error.message); },
    );
    return () => { active = false; };
  }, [section, runId, run?.phase, run?.state]);

  // Single-table & global batch execution states
  const [tableActionRunning, setTableActionRunning] = useState<string | null>(null);

  const runRef = useRef<MigrationRun | null>(null);
  runRef.current = run;

  // Monotonic sequence guard so stale GET polls never overwrite newer mutation responses
  const requestSeqRef = useRef(0);

  const applyLatestRun = useCallback((nextRun: MigrationRun, seq?: number) => {
    if (seq !== undefined && seq < requestSeqRef.current) {
      return;
    }
    setRun(nextRun);
  }, []);

  const loadReviewContext = useCallback(async () => {
    try {
      const ctx = await migrationsApi.getReviewContext(runId);
      setReviewContext(ctx);
    } catch (e: any) {
      console.warn('Could not load review context:', e);
    }
  }, [runId]);

  const loadRun = useCallback(
    async (quiet = false): Promise<MigrationRun | null> => {
      const seq = ++requestSeqRef.current;
      if (!quiet) setLoading(true);
      else setRefreshing(true);
      setError(null);

      try {
        const data = await migrationsApi.get(runId);
        if (seq < requestSeqRef.current) return null;
        setRun(data);
        if (data.state === 'AWAITING_LOAD_REVIEW') {
          void loadReviewContext();
        }
        return data;
      } catch (e: any) {
        if (seq >= requestSeqRef.current) {
          setError(e?.message || 'Failed to load migration details');
        }
        return null;
      } finally {
        if (seq >= requestSeqRef.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [runId, loadReviewContext]
  );

  useEffect(() => {
    void loadRun();
    const interval = setInterval(() => {
      const current = runRef.current;
      if (
        current &&
        ['RUNNING', 'LOADING', 'QUEUED', 'RECONCILING'].includes(current.state) &&
        !tableActionRunning &&
        !actingGate
      ) {
        void loadRun(true);
      }
    }, 2000);
    return () => clearInterval(interval);
  }, [loadRun, tableActionRunning, actingGate]);

  // Main Actions
  const handleStart = async () => {
    const seq = ++requestSeqRef.current;
    setActingGate(true);
    setRun((prev) => (prev ? { ...prev, state: 'RUNNING', error: null } : prev));
    try {
      const updated = await migrationsApi.start(runId);
      applyLatestRun(updated, seq);
      toast.success('Migration started');
      setTimeout(() => void loadRun(true), 800);
    } catch (e: any) {
      toast.error(e?.message || 'Failed to start migration');
      await loadRun(true);
    } finally {
      setActingGate(false);
    }
  };

  const retryMigration = async (useTargetIdentities = false, retryForeignKeys = false) => {
    if (useTargetIdentities && !window.confirm('Let Supabase assign the confirmed identity keys in this retry? Review any foreign-key mappings before you approve the write.')) return;
    setActingGate(true);
    try {
      const attempt = await migrationsApi.retry(runId, useTargetIdentities, retryForeignKeys);
      await navigate({ to: '/migrations/$id', params: { id: attempt.run_id }, search: { project_id: projectId } });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Could not retry the migration.');
    } finally {
      setActingGate(false);
    }
  };

  const deleteMigration = async () => {
    if (!window.confirm('Delete this migration run record? Rows already written to the destination will stay there.')) return;
    setActingGate(true);
    try {
      await migrationsApi.delete(runId);
      await navigate({ to: '/migrations', search: { project_id: projectId } });
      toast.success('Migration deleted');
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Could not delete the migration.');
    } finally {
      setActingGate(false);
    }
  };

  const handlePause = async () => {
    const seq = ++requestSeqRef.current;
    setActingGate(true);
    try {
      const updated = await migrationsApi.pause(runId);
      applyLatestRun(updated, seq);
      toast.info('Migration paused');
    } catch (e: any) {
      toast.error(e?.message || 'Failed to pause migration');
    } finally {
      setActingGate(false);
    }
  };

  const handleResume = async () => {
    const seq = ++requestSeqRef.current;
    setActingGate(true);
    setRun((prev) => (prev ? { ...prev, state: 'RUNNING', error: null } : prev));
    try {
      const updated = await migrationsApi.resume(runId);
      applyLatestRun(updated, seq);
      toast.success('Migration resumed');
      setTimeout(() => void loadRun(true), 800);
    } catch (e: any) {
      toast.error(e?.message || 'Failed to resume migration');
      await loadRun(true);
    } finally {
      setActingGate(false);
    }
  };

  const handleApproveLoad = async () => {
    const seq = ++requestSeqRef.current;
    setActingGate(true);
    setRun((prev) => (prev ? { ...prev, state: 'LOADING' } : prev));
    try {
      const updated = await migrationsApi.approveLoad(runId, {
        actor: reviewerName,
        comments: 'Approved via load review gate',
      });
      applyLatestRun(updated, seq);
      toast.success('Load gate approved. Committing into destination.');
      setTimeout(() => void loadRun(true), 800);
    } catch (e: any) {
      toast.error(e?.message || 'Approval failed');
      await loadRun(true);
    } finally {
      setActingGate(false);
    }
  };

  const handleAbort = async () => {
    if (!confirm('Stop this migration? Staged records will be discarded. Rows already written will stay in the destination.'))
      return;
    const seq = ++requestSeqRef.current;
    setActingGate(true);
    try {
      const updated = await migrationsApi.abort(runId, {
        actor: reviewerName,
        reason: 'Stopped from the migration overview',
      });
      applyLatestRun(updated, seq);
      toast.info('Migration aborted');
    } catch (e: any) {
      toast.error(e?.message || 'Abort failed');
    } finally {
      setActingGate(false);
    }
  };

  const handleSignoff = async () => {
    const seq = ++requestSeqRef.current;
    setActingGate(true);
    try {
      const updated = await migrationsApi.signoff(runId, {
        actor: reviewerName,
        comments: 'Final migration signoff approved',
      });
      applyLatestRun(updated, seq);
      toast.success('Migration signed off and locked');
    } catch (e: any) {
      toast.error(e?.message || 'Signoff failed');
    } finally {
      setActingGate(false);
    }
  };

  // Per-row Run Table with instant optimistic LOADING state & monotonic sequence guard
  const handleRunTable = async (tableName: string, currentState?: string, loadedCount?: number) => {
    if (currentState === 'COMPLETED' && (loadedCount || 0) > 0) {
      toast.info(`"${tableName}" has already been migrated.`);
      return;
    }

    const seq = ++requestSeqRef.current;
    setTableActionRunning(tableName);

    setRun((prev) =>
      prev
        ? {
            ...prev,
            table_statuses: prev.table_statuses.map((t) =>
              t.source_table === tableName ? { ...t, state: 'LOADING', error: null } : t
            ),
          }
        : prev
    );

    try {
      const updated = await migrationsApi.runTable(runId, tableName);
      applyLatestRun(updated, seq);

      const ts = updated.table_statuses?.find(
        (t) => t.source_table === tableName || t.target_table === tableName
      );
      if (ts?.state === 'FAILED') {
        toast.error(`${tableName} failed: ${ts.error || '0 rows written'}`);
      } else if (ts?.state === 'COMPLETED' && (ts.rows_loaded || 0) > 0) {
        toast.success(`${tableName}: ${fmtNum(ts.rows_loaded)} rows migrated`);
      } else {
        toast.error(`${tableName}: 0 rows migrated — open Migration Errors.`);
        void navigate({ to: '/migrations/$id/errors', params: { id: runId }, search: { project_id: projectId } });
      }
    } catch (e: any) {
      toast.error(e?.message || `Failed to run table ${tableName}`);
      await loadRun(true);
    } finally {
      setTableActionRunning(null);
    }
  };

  const tablesPage = useListPage(run?.table_statuses ?? [], runId);

  if (loading) {
    return <WorkspaceLoading label="Loading migration console…" />;
  }

  if (error || !run) {
    return (
      <div
        style={{ fontFamily: FONT_STACK }}
        className="min-h-[calc(100vh-4rem)] bg-background p-6 flex items-center justify-center"
      >
        <div className="max-w-md w-full bg-background border border-border rounded-2xl p-6 text-center space-y-3 shadow-xs">
          <AlertTriangle className="w-8 h-8 text-muted-foreground mx-auto" />
          <h2 className="text-base font-semibold text-foreground">
            Migration Not Available
          </h2>
          <p className="text-xs text-muted-foreground leading-relaxed">
            {error || 'Unable to retrieve migration details.'}
          </p>
          <div className="pt-2 flex justify-center gap-2">
            <button
              type="button"
              onClick={() => void loadRun()}
              className="px-3.5 py-1.5 bg-slate-900 text-white rounded-lg text-xs font-medium hover:bg-slate-800"
            >
              Retry
            </button>
            <button
              type="button"
              onClick={() =>
                navigate({
                  to: '/migrations',
                  search: { project_id: projectId },
                })
              }
              className="px-3.5 py-1.5 border border-border text-foreground rounded-lg text-xs font-medium hover:bg-muted"
            >
              Back to List
            </button>
          </div>
        </div>
      </div>
    );
  }

  const isDraft = run.state === 'DRAFT';
  const isRunning = ['RUNNING', 'LOADING', 'QUEUED', 'RECONCILING'].includes(run.state);
  const isPaused = run.state === 'PAUSED';
  const isAwaitingReview = run.state === 'AWAITING_LOAD_REVIEW';
  const isDone = ['COMPLETED', 'SIGNED_OFF', 'REHEARSED'].includes(run.state);
  const isFailed = ['FAILED', 'ABORTED'].includes(run.state);

  const tablesTotal = run.tables_total || 0;
  const tablesDone = run.tables_completed || 0;
  const phaseIndex = migrationPhases.findIndex(([phase]) => phase === run.phase);
  const phaseLabel = migrationPhases[phaseIndex]?.[1] ?? 'Migration';
  const capturedErrors = run.error_records?.length ?? 0;
  const overview = section === 'overview';
  const nextStep = isDraft ? 'Start the run to check the configuration and stage data.'
    : isAwaitingReview ? 'Review the staged data and approve the destination write.'
    : isFailed ? 'Open Errors to see what stopped the run.'
    : run.state === 'EXCEPTION_REVIEW' ? 'Review failed quality checks and captured errors.'
    : isPaused && run.is_paused ? 'The migration pauses at the next batch boundary. Resume when you are ready.'
    : isPaused ? 'Open Tables to continue the remaining table runs.'
    : run.state === 'COMPLETED' ? 'Review the reconciliation results and sign off.'
    : run.state === 'SIGNED_OFF' ? 'This migration has been signed off.'
    : run.state === 'REHEARSED' ? 'Rehearsal complete. Review the quality checks.'
    : 'The migration is running. Follow activity in Logs.';

  return (
    <div
      style={{ fontFamily: FONT_STACK }}
      className="min-h-[calc(100vh-4rem)] bg-background text-foreground pb-20"
    >
      <div className="w-full min-w-0 space-y-5 px-4 py-5 sm:px-6">
        {/* Executive Header */}
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 pb-1">
          <div className="flex items-start gap-3 min-w-0">
            <button
              type="button"
              onClick={() =>
                navigate({
                  to: '/migrations',
                  search: { project_id: projectId },
                })
              }
              className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-border bg-background text-muted-foreground hover:bg-muted transition shadow-xs"
              title="Back to migrations"
            >
              <ArrowLeft className="w-4 h-4" />
            </button>

            <div className="min-w-0 space-y-1">
              <div className="flex items-center gap-2 flex-wrap">
                <h1 className="text-xl font-bold tracking-tight text-foreground break-words">
                  {run.name || `Migration ${run.run_id.slice(0, 8)}`}
                </h1>
                <span className="font-mono text-[10px] px-1.5 py-0.5 rounded-md bg-background border border-border text-muted-foreground">
                  v{run.version_tag || '1.0.0'}
                </span>

                {isDraft && (
                  <span className="inline-flex items-center gap-1 text-[11px] font-medium px-2 py-0.5 rounded-md bg-muted text-foreground border border-border">
                    <FileEdit className="w-3 h-3 text-muted-foreground" />
                    Draft
                  </span>
                )}
                {isRunning && (
                  <span className="inline-flex items-center gap-1 text-[11px] font-medium px-2 py-0.5 rounded-md bg-slate-900 text-white">
                    <LoaderCircle className="w-3 h-3 animate-spin" />
                    {run.state === 'LOADING' ? 'Writing' : 'Running'}
                  </span>
                )}
                {isPaused && (
                  <span className="inline-flex items-center gap-1 text-[11px] font-medium px-2 py-0.5 rounded-md bg-amber-50 text-amber-800 border border-amber-200">
                    <Pause className="w-3 h-3 text-amber-700" />
                    Paused
                  </span>
                )}
                {isAwaitingReview && (
                  <span className="inline-flex items-center gap-1 text-[11px] font-medium px-2 py-0.5 rounded-md bg-muted text-foreground border border-border">
                    <Clock className="w-3 h-3 text-muted-foreground" />
                    Review Required
                  </span>
                )}
                {isDone && (
                  <span className="inline-flex items-center gap-1 text-[11px] font-medium px-2 py-0.5 rounded-md bg-emerald-50 text-emerald-800 border border-emerald-200">
                    <CheckCircle2 className="w-3 h-3 text-emerald-700" />
                    {run.state === 'SIGNED_OFF' ? 'Signed off' : run.state === 'REHEARSED' ? 'Rehearsal complete' : 'Completed'}
                  </span>
                )}
                {isFailed && (
                  <span className="inline-flex items-center gap-1 text-[11px] font-medium px-2 py-0.5 rounded-md bg-rose-50 text-rose-800 border border-rose-200">
                    <AlertTriangle className="w-3 h-3 text-rose-700" />
                    {run.state === 'ABORTED' ? 'Aborted' : 'Failed'}
                  </span>
                )}
                {run.state === 'EXCEPTION_REVIEW' && (
                  <span className="text-xs font-medium text-destructive">Needs review</span>
                )}
              </div>

              <div className="flex items-center gap-2 text-xs text-muted-foreground flex-wrap pt-0.5">
                <span className="flex items-center gap-1.5 text-foreground">
                  <Database className="w-3.5 h-3.5 text-muted-foreground" />
                  <span className="font-medium text-foreground">
                    {run.source_system_name || 'Source'}
                  </span>
                  {run.source_connector_type && (
                    <span className="text-[10px] px-1 py-0.2 rounded bg-muted text-muted-foreground font-mono uppercase">
                      {run.source_connector_type}
                    </span>
                  )}
                </span>

                <ArrowRight className="w-3.5 h-3.5 text-muted-foreground shrink-0" />

                <span className="flex items-center gap-1.5 text-foreground">
                  <Database className="w-3.5 h-3.5 text-muted-foreground" />
                  <span className="font-medium text-foreground">
                    {run.target_system_name || 'Target'}
                  </span>
                  {run.target_connector_type && (
                    <span className="text-[10px] px-1 py-0.2 rounded bg-muted text-muted-foreground font-mono uppercase">
                      {run.target_connector_type}
                    </span>
                  )}
                </span>
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 self-start lg:self-center">
            <button
              type="button"
              onClick={() => void loadRun(true)}
              disabled={refreshing}
              className="inline-flex items-center gap-1.5 h-8 px-3 rounded-lg border border-border bg-background text-xs font-medium text-foreground hover:bg-muted transition shadow-xs"
            >
              <RefreshCw
                className={`w-3.5 h-3.5 text-muted-foreground ${refreshing ? 'animate-spin' : ''}`}
              />
              <span>Refresh</span>
            </button>

            {overview && isDraft && (
              <button
                type="button"
                disabled={actingGate || Boolean(tableActionRunning)}
                onClick={handleStart}
                className="inline-flex items-center gap-1.5 h-8 px-3.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-medium transition shadow-xs disabled:opacity-50"
              >
                {actingGate ? (
                  <LoaderCircle className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Play className="w-3.5 h-3.5" />
                )}
                <span>Start Migration</span>
              </button>
            )}

            {overview && ((run.state === 'RUNNING' && run.phase !== 'PREFLIGHT') || run.state === 'LOADING') && (
              <button
                type="button"
                disabled={actingGate}
                onClick={handlePause}
                className="inline-flex items-center gap-1.5 h-8 px-3.5 rounded-lg border border-border bg-background hover:bg-muted text-foreground text-xs font-medium transition shadow-xs disabled:opacity-50"
              >
                <Pause className="w-3.5 h-3.5" />
                <span>Pause Run</span>
              </button>
            )}

            {overview && isPaused && run.is_paused && (
              <button
                type="button"
                disabled={actingGate}
                onClick={handleResume}
                className="inline-flex items-center gap-1.5 h-8 px-3.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-medium transition shadow-xs disabled:opacity-50"
              >
                {actingGate ? (
                  <LoaderCircle className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <RotateCcw className="w-3.5 h-3.5" />
                )}
                <span>Resume Run</span>
              </button>
            )}

            {overview && isPaused && run.is_paused && <button type="button" className="studio-utility text-destructive"
              disabled={actingGate} onClick={handleAbort}>Stop run</button>}

            {overview && !isRunning && !(isPaused && run.is_paused) && <button type="button" className="studio-utility text-destructive"
              disabled={actingGate || Boolean(tableActionRunning)} onClick={() => void deleteMigration()}>Delete run</button>}

            {overview && run.state === 'COMPLETED' && (
              <button
                type="button"
                disabled={actingGate}
                onClick={handleSignoff}
                className="inline-flex items-center gap-1.5 h-8 px-3.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-medium transition shadow-xs disabled:opacity-50"
              >
                <ShieldCheck className="w-3.5 h-3.5" />
                <span>Formal Sign-Off</span>
              </button>
            )}
          </div>
        </div>

        <MigrationRunNav runId={runId} projectId={projectId} section={section} errors={capturedErrors} />

        {overview && <section aria-label="Run progress" className="space-y-4 rounded-lg bg-card p-4 shadow-sm sm:p-5">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 className="text-base font-semibold">{isDraft ? 'Ready to start' : run.phase === 'DONE' && isDone ? 'Run outcome' : phaseLabel}</h2>
              <p className="mt-1 text-sm text-muted-foreground">{nextStep}</p>
            </div>
            {(run.error || capturedErrors > 0 || isFailed) && <Link to="/migrations/$id/errors" params={{ id: runId }}
              search={{ project_id: projectId }} className="studio-utility text-destructive">View errors</Link>}
            {(isFailed || (isPaused && !run.is_paused)) && !run.rows_loaded && (
              <div className="flex flex-wrap gap-2">
                <button type="button" className="studio-utility" disabled={actingGate} onClick={() => void retryMigration()}>
                  {run.retry_run_id ? 'Open retry' : 'Retry migration'}
                </button>
                {!run.retry_run_id && run.error_records?.some(record => /428C9.*GENERATED ALWAYS/i.test(record.error_message)) && (
                  <button type="button" className="studio-utility" disabled={actingGate} onClick={() => void retryMigration(true)}>Retry with Supabase IDs</button>
                )}
              </div>
            )}
            {run.state === 'EXCEPTION_REVIEW' && <Link to="/migrations/$id" params={{ id: runId }}
              search={{ project_id: projectId, view: 'quality' }} className="studio-utility">Review quality checks</Link>}
            {(run.state === 'EXCEPTION_REVIEW' || isFailed) && run.table_statuses.some(table =>
              table.state === 'FAILED' && !table.rows_loaded && run.error_records?.some(error =>
                error.target_table === table.target_table && error.error_message.includes('23503'),
              )
            ) && <button type="button" className="studio-utility" disabled={actingGate} onClick={() => void retryMigration(false, true)}>
              {run.retry_run_id ? 'Open retry' : 'Review foreign-key retry'}
            </button>}
          </div>
          <ol className="grid grid-cols-2 gap-2 sm:grid-cols-4 xl:grid-cols-8">
            {migrationPhases.map(([phase, label], index) => {
              const current = index === phaseIndex;
              const complete = index < phaseIndex || (phase === 'DONE' && run.state === 'SIGNED_OFF');
              return <li key={phase} aria-current={current ? 'step' : undefined}
                className={`flex min-h-9 items-center gap-2 rounded-md px-2 text-xs ${current ? 'bg-primary/10 font-semibold text-primary' : 'bg-muted/40 text-muted-foreground'}`}>
                {complete && <Check size={14} className="shrink-0" />}
                {current && isRunning && <LoaderCircle size={14} className="shrink-0 animate-spin" />}
                {label}
              </li>;
            })}
          </ol>
          <dl className="grid grid-cols-2 gap-4 text-sm sm:grid-cols-4">
            <div><dt className="text-muted-foreground">Tables completed</dt><dd className="font-semibold tabular-nums">{fmtNum(tablesDone)} / {fmtNum(tablesTotal)}</dd></div>
            <div><dt className="text-muted-foreground">Source rows read</dt><dd className="font-semibold tabular-nums">{fmtNum(run.rows_extracted)}</dd></div>
            <div><dt className="text-muted-foreground">Target rows written</dt><dd className="font-semibold tabular-nums">{fmtNum(run.rows_loaded)}</dd></div>
            <div><dt className="text-muted-foreground">Failed rows</dt><dd className={`font-semibold tabular-nums ${run.rows_failed ? 'text-destructive' : ''}`}>{fmtNum(run.rows_failed)}</dd></div>
          </dl>
        </section>}

        {/* Review Gate Card */}
        {overview && isAwaitingReview && (
          <div className="bg-background border border-border rounded-xl p-5 shadow-xs space-y-4">
            <div className="flex items-start justify-between gap-3 border-b border-border pb-3">
              <div className="space-y-1">
                <div className="flex items-center gap-2">
                  <ShieldAlert className="w-4 h-4 text-foreground" />
                  <h3 className="text-sm font-semibold text-foreground">
                    Review Gate: Target Write Approval Required
                  </h3>
                </div>
                <p className="text-xs text-muted-foreground leading-relaxed">
                  Extraction and transformations have succeeded. Confirm target system writes before committing data.
                </p>
              </div>
              <span className="px-2 py-0.5 rounded-md bg-muted text-foreground text-xs font-mono font-medium border border-border">
                Gate A
              </span>
            </div>

            {reviewContext && (
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 bg-muted p-3.5 rounded-lg border border-border text-xs">
                <div>
                  <span className="text-muted-foreground block text-[11px]">Extracted Rows</span>
                  <span className="font-mono font-semibold text-foreground">
                    {fmtNum(reviewContext.total_source_rows)}
                  </span>
                </div>
                <div>
                  <span className="text-muted-foreground block text-[11px]">Est. Target Rows</span>
                  <span className="font-mono font-semibold text-foreground">
                    {fmtNum(reviewContext.total_target_rows_after_estimate)}
                  </span>
                </div>
                <div>
                  <span className="text-muted-foreground block text-[11px]">Audit Recommendation</span>
                  <span
                    className={`font-semibold ${
                      reviewContext.recommendation === 'SAFE_TO_LOAD'
                        ? 'text-emerald-700'
                        : 'text-amber-700'
                    }`}
                  >
                    {reviewContext.recommendation}
                  </span>
                </div>
              </div>
            )}

            <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3 pt-2">
              <input
                type="text"
                value={reviewerName}
                onChange={(e) => setReviewerName(e.target.value)}
                placeholder="Reviewer Name / Email"
                className="h-8 px-3 rounded-lg border border-border bg-background text-xs text-foreground focus:outline-none focus:border-border"
              />

              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  disabled={actingGate}
                  onClick={handleAbort}
                  className="h-8 px-3 rounded-lg border border-border bg-background hover:bg-muted text-muted-foreground text-xs font-medium transition disabled:opacity-50"
                >
                  Abort Migration
                </button>
                <button
                  type="button"
                  disabled={actingGate}
                  onClick={handleApproveLoad}
                  className="inline-flex items-center gap-1.5 h-8 px-3.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-medium transition shadow-xs disabled:opacity-50"
                >
                  {actingGate ? (
                    <LoaderCircle className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <CheckCircle2 className="w-3.5 h-3.5" />
                  )}
                  <span>Approve & Commit Writes</span>
                </button>
              </div>
            </div>
          </div>
        )}

        {section === 'quality' && (qualityError ? <p role="alert">{qualityError}</p> : !quality ? (
          <WorkspaceLoading label="Loading quality checks…" />
        ) : (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-base font-semibold">Quality checks</h2>
              <Link to="/migrations/validation-errors" search={{ project_id: projectId, run_id: runId }} className="studio-utility">Validation errors</Link>
            </div>
            {quality.evidence_verified !== null && (
              <div className="flex flex-wrap items-center justify-between gap-3 text-sm">
                <p>{quality.evidence_verified ? 'Signed evidence verified' : 'Signed evidence verification failed'}</p>
                <button type="button" onClick={() => void exportEvidence()} className="font-medium text-primary hover:underline">Download evidence</button>
              </div>
            )}
            <section className="rounded-lg bg-card p-4 shadow-sm">
              <h2 className="mb-3 text-sm font-semibold">Validation</h2>
              {!quality.validations.length && <p className="text-sm text-muted-foreground">No validation results yet.</p>}
              <ul className="divide-y divide-border text-sm">
                {quality.validations.map((check) => <li key={`${check.table}-${check.rule_id}-${check.severity}`} className="flex flex-wrap justify-between gap-2 py-2">
                  <span>{check.table ? `${check.table} · ` : ''}{check.rule_id} · {check.severity}</span>
                  <span>{check.failed.toLocaleString()} of {check.checked.toLocaleString()} failed</span>
                </li>)}
              </ul>
            </section>
            <section className="rounded-lg bg-card p-4 shadow-sm">
              <h2 className="mb-3 text-sm font-semibold">Reconciliation</h2>
              {!quality.reconciliations.length && <p className="text-sm text-muted-foreground">No reconciliation results yet.</p>}
              <ul className="divide-y divide-border text-sm">
                {quality.reconciliations.map((check) => <li key={check.recon_result_id} className="py-2">
                  <div className="flex justify-between gap-2"><span>{check.control_id}</span><strong>{check.passed ? 'Passed' : 'Failed'}</strong></div>
                  <div className="break-all text-xs text-muted-foreground">Staged {check.source_value} · Target {check.target_value}</div>
                </li>)}
              </ul>
            </section>
          </div>
        ))}

        {/* Tab 1: Tables Execution Matrix */}
        {section === 'tables' && (
          <div className="space-y-3">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 px-1">
              <div className="flex items-center gap-3 text-xs text-muted-foreground">
                <span>Per-table migration status and execution</span>
                <span className="font-mono text-muted-foreground">
                  ({run.table_statuses?.filter((t) => t.state === 'COMPLETED').length || 0} of{' '}
                  {run.table_statuses?.length || 0} completed)
                </span>
              </div>

            </div>

            <div className="bg-background rounded-xl border border-border divide-y divide-border shadow-xs overflow-hidden">
              {(run.table_statuses || []).length === 0 ? (
                <div className="p-8 text-center text-xs text-muted-foreground">
                  No table status entries recorded yet.
                </div>
              ) : (
                tablesPage.items.map((ts) => {
                  const isTableRunning = tableActionRunning === ts.source_table;
                  const isTableCompleted = ts.state === 'COMPLETED' && (ts.rows_loaded || 0) > 0;
                  const isTableFailed = ts.state === 'FAILED';

                  return (
                    <div
                      key={`${ts.source_table}-${ts.target_table}`}
                      className="p-3.5 flex flex-col lg:flex-row lg:items-center justify-between gap-3 hover:bg-muted transition"
                    >
                      <div className="space-y-1.5 min-w-0 flex-1">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="font-mono text-xs font-semibold text-foreground break-all">
                            {ts.source_table}
                          </span>
                          <ArrowRight className="w-3.5 h-3.5 text-muted-foreground shrink-0" />
                          <span className="font-mono text-xs font-semibold text-foreground break-all">
                            {ts.target_table}
                          </span>
                          <span className="text-[10px] font-mono px-1.5 py-0.2 rounded bg-muted text-muted-foreground border border-border">
                            {ts.load_mode}
                          </span>

                          {isTableCompleted ? (
                            <span className="inline-flex items-center gap-1 text-[10px] font-medium px-2 py-0.2 rounded bg-emerald-50 text-emerald-800 border border-emerald-200">
                              <Check className="w-3 h-3 text-emerald-600" />
                              Completed
                            </span>
                          ) : isTableFailed ? (
                            <span className="inline-flex items-center gap-1 text-[10px] font-medium px-2 py-0.2 rounded bg-rose-50 text-rose-800 border border-rose-200">
                              <AlertTriangle className="w-3 h-3 text-rose-600" />
                              Failed
                            </span>
                          ) : ts.state === 'LOADING' ? (
                            <span className="inline-flex items-center gap-1 text-[10px] font-medium px-2 py-0.2 rounded bg-slate-900 text-white">
                              <LoaderCircle className="w-3 h-3 animate-spin" />
                              Loading
                            </span>
                          ) : (
                            <span className="text-[10px] font-medium px-2 py-0.2 rounded bg-muted text-muted-foreground">
                              {ts.state}
                            </span>
                          )}
                        </div>

                        <div className="flex items-center gap-2.5 text-[11px] text-muted-foreground font-mono flex-wrap">
                          <span>Extracted: {fmtNum(ts.rows_extracted)}</span>
                          <span>·</span>
                          <span className="text-foreground font-semibold">
                            Loaded: {fmtNum(ts.rows_loaded)}
                          </span>
                          {Number(ts.rows_failed) > 0 && (
                            <>
                              <span>·</span>
                              <span className="text-rose-700 font-semibold">
                                Failed: {fmtNum(ts.rows_failed)}
                              </span>
                            </>
                          )}
                          {ts.duration_ms && (
                            <>
                              <span>·</span>
                              <span>{(ts.duration_ms / 1000).toFixed(1)}s</span>
                            </>
                          )}
                        </div>

                        {ts.error && (
                          <div className="text-[11px] text-rose-800 font-mono bg-rose-50 p-2 rounded-lg border border-rose-200 break-words">
                            {ts.error}
                          </div>
                        )}
                      </div>

                      <div className="flex items-center gap-2 self-end lg:self-center shrink-0">
                        <button
                          type="button"
                          disabled={
                            isTableCompleted ||
                            isTableRunning ||
                            !['DRAFT', 'PAUSED', 'FAILED'].includes(run.state) ||
                            Boolean(tableActionRunning)
                          }
                          onClick={() =>
                            handleRunTable(ts.source_table, ts.state, ts.rows_loaded)
                          }
                          className={`inline-flex items-center gap-1.5 h-8 px-3 rounded-lg text-xs font-medium transition shadow-xs ${
                            isTableCompleted
                              ? 'border border-border bg-muted text-muted-foreground cursor-not-allowed'
                              : 'bg-slate-900 hover:bg-slate-800 text-white disabled:opacity-40'
                          }`}
                        >
                          {isTableRunning ? (
                            <>
                              <LoaderCircle className="w-3 h-3 animate-spin" />
                              <span>Running…</span>
                            </>
                          ) : isTableCompleted ? (
                            <>
                              <Check className="w-3 h-3" />
                              <span>Completed</span>
                            </>
                          ) : (
                            <>
                              <Play className="w-3 h-3" />
                              <span>Run Table</span>
                            </>
                          )}
                        </button>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
            <ListPagination page={tablesPage} />
          </div>
        )}

        {/* Tab 3: Preflight Gates & Audit */}
        {section === 'gates' && (
          <div className="space-y-4">
            <div className="bg-background rounded-xl border border-border p-5 space-y-4 shadow-xs">
              <h3 className="text-sm font-semibold text-foreground border-b border-border pb-2.5">
                Pre-Flight Checks
              </h3>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {(run.preflight_gates || []).map((gate) => {
                  const passed = gate.status === 'PASSED';
                  const isWarn = gate.status === 'WARNING';

                  return (
                    <div
                      key={gate.gate_id}
                      className="p-3 rounded-lg border border-border bg-muted flex items-start gap-3"
                    >
                      {passed ? (
                        <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
                      ) : isWarn ? (
                        <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                      ) : (
                        <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                      )}
                      <div className="space-y-0.5 min-w-0">
                        <div className="text-xs font-semibold font-mono text-foreground capitalize">
                          {gate.name.replace(/_/g, ' ')}
                        </div>
                        <p className="text-[11px] text-muted-foreground">
                          {gate.message || (passed ? 'Gate passed successfully' : 'Check failed')}
                        </p>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            <div className="bg-background rounded-xl border border-border p-5 space-y-2.5 shadow-xs">
              <h3 className="text-sm font-semibold text-foreground">
                Manifest Record
              </h3>
              <div className="space-y-1 text-xs">
                <span className="text-muted-foreground">Manifest ID:</span>
                <span className="font-mono text-foreground ml-2">{run.manifest_id}</span>
              </div>
              <div className="space-y-1 text-xs">
                <span className="text-muted-foreground">Created:</span>
                <span className="text-foreground ml-2">
                  {fmtDate(run.created_at)}
                </span>
              </div>
              {run.signoff && (
                <div className="p-3 bg-muted border border-border rounded-lg text-xs space-y-1 text-foreground">
                  <div className="font-semibold text-foreground">Formal Sign-Off Confirmed</div>
                  <div>Actor: {run.signoff.actor}</div>
                  <div>Comments: {run.signoff.comments}</div>
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
